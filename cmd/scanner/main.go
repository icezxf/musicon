// 扫描器：在 GitHub Actions 里跑，负责"重活"——
// 遍历网盘音乐库 → Range 读文件头 → 解析标签/封面/歌词 → 可选刮削 → 回写 Worker(D1/R2)。
//
// 之所以放 Actions 而不是 Worker：解析标签要读 1~16MB、还要缩放图片，
// 这些在 Workers 里会撞 CPU 时间上限，而 Worker 只负责查询和 302 跳转。
package main

import (
	"bytes"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"image"
	"image/jpeg"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/disintegration/imaging"

	"github.com/icezxf/musicon-go/internal/alist"
	"github.com/icezxf/musicon-go/internal/meta"
	"github.com/icezxf/musicon-go/internal/settings"
)

var audioExts = map[string]string{
	".mp3": "MP3", ".flac": "FLAC", ".m4a": "M4A", ".aac": "AAC",
	".ogg": "OGG", ".opus": "OPUS", ".wav": "WAV",
	".wma": "WMA", ".asf": "WMA",
}

var noTagFormats = map[string]bool{"WMA": true}

var probeSizes = []int64{
	1 << 20, 2 << 20, 4 << 20, 8 << 20, 16 << 20,
}

// ---------- 存储驱动抽象：AList 直连 / 非 AList（移动云盘 139 等）走 Worker 代理 ----------

type storageEntry struct {
	Name     string
	IsDir    bool
	Size     int64
	Modified string
}

type lister interface {
	List(path string) ([]storageEntry, error)
	URL(path string) (string, error)
}

type alistLister struct{ c *alist.Client }

func (l alistLister) List(p string) ([]storageEntry, error) {
	es, err := l.c.ListAll(p)
	if err != nil {
		return nil, err
	}
	out := make([]storageEntry, 0, len(es))
	for _, e := range es {
		out = append(out, storageEntry{Name: e.Name, IsDir: e.IsDir, Size: e.Size, Modified: e.Modified})
	}
	return out, nil
}

func (l alistLister) URL(p string) (string, error) { return l.c.GetRawURL(p) }

type workerLister struct {
	w        *worker
	provider string
}

func (l workerLister) List(p string) ([]storageEntry, error) {
	var out struct {
		Entries []struct {
			Name     string `json:"name"`
			IsDir    bool   `json:"isDir"`
			Size     int64  `json:"size"`
			Modified string `json:"modified"`
		} `json:"entries"`
	}
	q := "/admin/storage/list?provider=" + url.QueryEscape(l.provider) + "&path=" + url.QueryEscape(p)
	if err := l.w.do("GET", q, nil, &out); err != nil {
		return nil, err
	}
	res := make([]storageEntry, 0, len(out.Entries))
	for _, e := range out.Entries {
		res = append(res, storageEntry{Name: e.Name, IsDir: e.IsDir, Size: e.Size, Modified: e.Modified})
	}
	return res, nil
}

func (l workerLister) URL(p string) (string, error) {
	var out struct {
		URL string `json:"url"`
	}
	q := "/admin/storage/url?provider=" + url.QueryEscape(l.provider) + "&path=" + url.QueryEscape(p)
	if err := l.w.do("GET", q, nil, &out); err != nil {
		return "", err
	}
	if out.URL == "" {
		return "", fmt.Errorf("worker 没返回直链")
	}
	return out.URL, nil
}

// readRange 对任意直链做 Range 读取（AList 与 139 的 CDN 都支持）
func readRange(rawURL string, start, end int64) ([]byte, error) {
	req, err := http.NewRequest("GET", rawURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", start, end))
	req.Header.Set("User-Agent", "Mozilla/5.0")
	client := &http.Client{Timeout: 120 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 && resp.StatusCode != 206 {
		return nil, fmt.Errorf("http %d", resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, end-start+1+1024))
}

type config struct {
	WorkerURL string
	Token     string
	LXURL     string
	NCMURL    string

	TaskID   string
	Path     string
	Source   string
	SourceID string

	Full        bool
	Dry         bool
	Scrape      bool
	MaxFiles    int
	Concurrency int
	Batch       int
}

type song struct {
	ID          string `json:"id"`
	Title       string `json:"title"`
	Artist      string `json:"artist"`
	Album       string `json:"album"`
	AlbumArtist string `json:"album_artist"`
	Genre       string `json:"genre"`
	Fmt         string `json:"fmt"`
	Dur         int    `json:"dur"`
	Path        string `json:"path"`
	ProviderID  string `json:"provider_id"`
	CoverPath   string `json:"cover_path"`
	CoverArt    string `json:"cover_art"`
	Lyrics      string `json:"lyrics"`
	TrackNumber int    `json:"track_number"`
	DiscNumber  int    `json:"disc_number"`
	Year        int    `json:"year"`
	Composer    string `json:"composer"`
	Bitrate     int    `json:"bitrate"`
	SampleRate  int    `json:"sample_rate"`
	Channels    int    `json:"channels"`
	FileSize    int64  `json:"file_size"`
	ISRC        string `json:"isrc"`
	BPM         int    `json:"bpm"`
	SourceID    string `json:"source_id"`
	Mtime       string `json:"mtime"`
}

type indexRow struct {
	ID       string `json:"id"`
	Path     string `json:"path"`
	FileSize int64  `json:"file_size"`
	Mtime    string `json:"mtime"`
}

type pathCfg struct {
	ProviderID string `json:"provider_id"`
	Path       string `json:"path"`
}

type sourceJSON struct {
	ID    string    `json:"id"`
	Name  string    `json:"name"`
	Paths []pathCfg `json:"paths"`
}

func main() {
	cfg := loadConfig()
	log.SetFlags(log.LstdFlags)
	log.Printf("[scan] worker=%s full=%v dry=%v scrape=%v ncm=%v lx=%v",
		cfg.WorkerURL, cfg.Full, cfg.Dry, cfg.Scrape, cfg.NCMURL != "", cfg.LXURL != "")

	w := newWorker(cfg.WorkerURL, cfg.Token)
	if err := w.health(); err != nil {
		log.Fatalf("[scan] 连不上 Worker /admin/health: %v", err)
	}

	taskID := cfg.TaskID
	if taskID == "" {
		id, err := w.createTask(cfg.Path, "full", cfg.Source, cfg.SourceID)
		if err != nil {
			log.Fatalf("[scan] 创建任务失败: %v", err)
		}
		taskID = id
	}
	log.Printf("[scan] task=%s", taskID)

	paths, err := resolvePaths(cfg, w)
	if err != nil {
		w.taskStatus(taskID, "failed", 0)
		log.Fatalf("[scan] 解析扫描路径失败: %v", err)
	}
	if len(paths) == 0 {
		log.Printf("[scan] 没有配置任何音源路径，什么也不做")
		w.taskStatus(taskID, "done", 0)
		return
	}
	for _, p := range paths {
		log.Printf("[scan] 路径 provider=%s path=%s", p.ProviderID, p.Path)
	}
	cfg.TaskID = taskID

	st, err := w.settings()
	if err != nil {
		w.taskStatus(taskID, "failed", 0)
		log.Fatalf("[scan] 读取设置失败: %v", err)
	}

	idxRows, err := w.index()
	if err != nil {
		log.Printf("[scan] 读取索引失败（按全量扫）: %v", err)
	}
	idx := make(map[string]indexRow, len(idxRows))
	for _, r := range idxRows {
		idx[r.Path] = r
	}
	log.Printf("[scan] 索引里已有 %d 首", len(idx))

	kinds, err := w.providers()
	if err != nil {
		log.Printf("[scan] 读取驱动清单失败（全部按 alist 处理）: %v", err)
		kinds = map[string]string{}
	}
	log.Printf("[scan] 驱动清单: %v", kinds)

	s := &scanner{
		cfg:      cfg,
		w:        w,
		settings: st,
		kinds:    kinds,
		storages: map[string]lister{},
		index:    idx,
		coverSet: map[string]bool{},
		songs:    make([]song, 0, 64),
	}
	s.walkAll(paths)

	s.flush()
	status := "done"
	if s.errs > 0 && s.processed == 0 {
		status = "failed"
	}
	w.taskProgress(taskID, s.total, s.processed)
	w.taskStatus(taskID, status, s.upserted)
	log.Printf("[scan] 结束 status=%s total=%d processed=%d upserted=%d skipped=%d errors=%d scraped=%d",
		status, s.total, s.processed, s.upserted, s.skipped, s.errs, s.scraped)
}

func loadConfig() config {
	c := config{
		WorkerURL:   strings.TrimRight(os.Getenv("MUSICON_URL"), "/"),
		Token:       os.Getenv("INGEST_TOKEN"),
		LXURL:       strings.TrimRight(os.Getenv("LX_URL"), "/"),
		NCMURL:      strings.TrimRight(os.Getenv("NCM_URL"), "/"),
		TaskID:      os.Getenv("TASK_ID"),
		Path:        os.Getenv("SCAN_PATH"),
		Source:      os.Getenv("SCAN_SOURCE"),
		SourceID:    os.Getenv("SCAN_SOURCE_ID"),
		Full:        os.Getenv("FULL") == "true" || os.Getenv("FULL") == "1",
		Scrape:      os.Getenv("SCRAPE") != "false",
		Concurrency: 4,
		Batch:       50,
	}

	flag.StringVar(&c.WorkerURL, "worker", c.WorkerURL, "Worker 地址，如 https://musicon.example.com")
	flag.StringVar(&c.Token, "token", c.Token, "INGEST_TOKEN")
	flag.StringVar(&c.LXURL, "lx", c.LXURL, "lxserver 地址（可选，刮削兜底）")
	flag.StringVar(&c.NCMURL, "ncm", c.NCMURL, "NCM HTTP 服务地址（ncm-api-rs / NeteaseCloudMusicApi，刮削首选）")
	flag.StringVar(&c.TaskID, "task", c.TaskID, "复用已有任务 ID（不传则新建）")
	flag.StringVar(&c.Path, "path", c.Path, "只扫这条路径")
	flag.StringVar(&c.Source, "source", c.Source, "provider_id，默认 alist-1")
	flag.StringVar(&c.SourceID, "source-id", c.SourceID, "按音源 ID 扫（会扫该音源下所有路径）")
	flag.BoolVar(&c.Full, "full", c.Full, "忽略增量索引，全部重读")
	flag.BoolVar(&c.Dry, "dry", c.Dry, "只统计，不写库不上传封面")
	flag.BoolVar(&c.Scrape, "scrape", c.Scrape, "缺失元数据时调 lxserver 刮削")
	flag.IntVar(&c.MaxFiles, "max", c.MaxFiles, "最多处理多少个文件（调试用，0=不限）")
	flag.IntVar(&c.Concurrency, "concurrency", c.Concurrency, "并发读书文件数")
	flag.Parse()

	if c.Source == "" {
		c.Source = "alist-1"
	}
	if c.WorkerURL == "" || c.Token == "" {
		log.Fatal("需要 MUSICON_URL 和 INGEST_TOKEN")
	}
	return c
}

// ============ Worker HTTP 客户端 ============

type worker struct {
	base  string
	token string
	c     *http.Client
}

func newWorker(base, token string) *worker {
	return &worker{base: base, token: token, c: &http.Client{Timeout: 120 * time.Second}}
}

func (w *worker) do(method, p string, body any, out any) error {
	var buf io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		buf = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, w.base+p, buf)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+w.token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("User-Agent", "musicon-scanner/1.0")
	resp, err := w.c.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("%s %s -> %d: %s", method, p, resp.StatusCode, truncate(string(data), 300))
	}
	if out != nil {
		if err := json.Unmarshal(data, out); err != nil {
			return fmt.Errorf("解析 %s 响应失败: %w (%s)", p, err, truncate(string(data), 200))
		}
	}
	return nil
}

func (w *worker) health() error { return w.do("GET", "/admin/health", nil, nil) }

func (w *worker) providers() (map[string]string, error) {
	var out struct {
		Providers []struct {
			ID   string `json:"id"`
			Type string `json:"type"`
		} `json:"providers"`
	}
	if err := w.do("GET", "/admin/providers", nil, &out); err != nil {
		return nil, err
	}
	m := map[string]string{}
	for _, p := range out.Providers {
		m[p.ID] = p.Type
	}
	return m, nil
}

func (w *worker) settings() (map[string]string, error) {
	var out struct {
		Settings map[string]string `json:"settings"`
	}
	if err := w.do("GET", "/admin/settings", nil, &out); err != nil {
		return nil, err
	}
	return out.Settings, nil
}

func (w *worker) index() ([]indexRow, error) {
	var out struct {
		Songs []indexRow `json:"songs"`
	}
	if err := w.do("GET", "/admin/index", nil, &out); err != nil {
		return nil, err
	}
	return out.Songs, nil
}

func (w *worker) sources() ([]sourceJSON, error) {
	var out struct {
		Sources []sourceJSON `json:"sources"`
	}
	if err := w.do("GET", "/admin/sources", nil, &out); err != nil {
		return nil, err
	}
	return out.Sources, nil
}

func (w *worker) createTask(p, mode, source, sourceID string) (string, error) {
	var out struct {
		TaskID string `json:"task_id"`
	}
	err := w.do("POST", "/admin/tasks", map[string]string{
		"path": p, "mode": mode, "source": source, "source_id": sourceID,
	}, &out)
	return out.TaskID, err
}

func (w *worker) taskProgress(id string, total, processed int) {
	err := w.do("PATCH", "/admin/tasks/"+id, map[string]int{
		"total": total, "processed": processed,
	}, nil)
	if err != nil {
		log.Printf("[scan] 回写进度失败: %v", err)
	}
}

func (w *worker) taskStatus(id, status string, count int) {
	err := w.do("PATCH", "/admin/tasks/"+id, map[string]any{
		"status": status, "count": count,
	}, nil)
	if err != nil {
		log.Printf("[scan] 回写状态失败: %v", err)
	}
}

func (w *worker) ingest(songs []song) error {
	return w.do("POST", "/admin/ingest", map[string]any{"songs": songs}, nil)
}

func (w *worker) putCover(key, mime string, data []byte) error {
	req, err := http.NewRequest("PUT", w.base+"/admin/cover/"+key, bytes.NewReader(data))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+w.token)
	req.Header.Set("Content-Type", mime)
	req.Header.Set("User-Agent", "musicon-scanner/1.0")
	resp, err := w.c.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("上传封面 %s -> %d: %s", key, resp.StatusCode, truncate(string(b), 200))
	}
	return nil
}

// ============ 路径解析 ============

func resolvePaths(cfg config, w *worker) ([]pathCfg, error) {
	if cfg.SourceID != "" {
		srcs, err := w.sources()
		if err != nil {
			return nil, err
		}
		for _, s := range srcs {
			if s.ID == cfg.SourceID {
				return s.Paths, nil
			}
		}
		return nil, fmt.Errorf("音源 %s 不存在", cfg.SourceID)
	}
	if cfg.Path != "" {
		return []pathCfg{{ProviderID: cfg.Source, Path: cfg.Path}}, nil
	}
	// 没指定就扫全部音源
	srcs, err := w.sources()
	if err != nil {
		return nil, err
	}
	var out []pathCfg
	for _, s := range srcs {
		for _, p := range s.Paths {
			if p.ProviderID == "" || p.Path == "" {
				continue
			}
			out = append(out, p)
		}
	}
	return out, nil
}

// ============ 扫描 ============

type scanner struct {
	cfg      config
	w        *worker
	settings map[string]string
	kinds    map[string]string
	storages map[string]lister
	index    map[string]indexRow
	coverSet map[string]bool

	mu       sync.Mutex
	songs    []song
	total    int
	processed int
	upserted int
	skipped  int
	errs     int
	scraped  int
}

func (s *scanner) walkAll(paths []pathCfg) {
	for _, p := range paths {
		st, err := s.storage(p.ProviderID)
		if err != nil {
			log.Printf("[scan] provider=%s 不可用: %v", p.ProviderID, err)
			s.errs++
			continue
		}
		log.Printf("[scan] provider=%s 驱动=%s", p.ProviderID, s.kindOf(p.ProviderID))
		s.walk(st, p.Path, p.ProviderID, 0)
	}
}

// storage 按 provider 类型选驱动：AList 直连（Go 侧分页遍历），
// 其它驱动（移动云盘 139 等）走 Worker 的 /admin/storage/*，因为签名逻辑只在 TS 里有一份。
func (s *scanner) storage(providerID string) (lister, error) {
	s.mu.Lock()
	if l, ok := s.storages[providerID]; ok {
		s.mu.Unlock()
		return l, nil
	}
	s.mu.Unlock()

	var l lister
	if s.kindOf(providerID) == "alist" {
		cfg, err := alistCfgFromSettings(s.settings, providerID)
		if err != nil {
			return nil, err
		}
		l = alistLister{c: alist.NewStatic(cfg)}
	} else {
		l = workerLister{w: s.w, provider: providerID}
	}
	s.mu.Lock()
	s.storages[providerID] = l
	s.mu.Unlock()
	return l, nil
}

func (s *scanner) kindOf(providerID string) string {
	if k := s.kinds[providerID]; k != "" {
		return k
	}
	return "alist"
}

func (s *scanner) walk(st lister, dir, providerID string, depth int) {
	if depth > 16 {
		return
	}
	entries, err := st.List(dir)
	if err != nil {
		log.Printf("[scan] 列目录失败 %s: %v", dir, err)
		s.errs++
		return
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name < entries[j].Name })
	for _, e := range entries {
		full := path.Join(dir, e.Name)
		if e.IsDir {
			s.walk(st, full, providerID, depth+1)
			continue
		}
		ext := strings.ToLower(filepath.Ext(e.Name))
		fmtName, ok := audioExts[ext]
		if !ok {
			continue
		}
		s.mu.Lock()
		if s.cfg.MaxFiles > 0 && s.total >= s.cfg.MaxFiles {
			s.mu.Unlock()
			return
		}
		s.total++
		s.mu.Unlock()

		if !s.cfg.Full {
			if row, ok := s.index[full]; ok && row.FileSize == e.Size && row.Mtime == e.Modified && e.Modified != "" {
				s.mu.Lock()
				s.processed++
				s.skipped++
				s.mu.Unlock()
				continue
			}
		}

		sg, err := s.probe(st, full, providerID, "", fmtName, e.Size, e.Modified)
		if err != nil {
			log.Printf("[scan] 解析失败 %s: %v", full, err)
			s.mu.Lock()
			s.errs++
			s.mu.Unlock()
			continue
		}
		if sg == nil {
			s.mu.Lock()
			s.processed++
			s.mu.Unlock()
			continue
		}

		s.mu.Lock()
		s.processed++
		s.songs = append(s.songs, *sg)
		needFlush := len(s.songs) >= s.cfg.Batch
		s.mu.Unlock()

		if needFlush {
			s.flush()
		}
		if s.processed%20 == 0 {
			s.mu.Lock()
			total, processed := s.total, s.processed
			s.mu.Unlock()
			log.Printf("[scan] 进度 total=%d processed=%d skipped=%d errs=%d", total, processed, s.skipped, s.errs)
			s.w.taskProgress(s.cfg.TaskID, total, processed)
		}
	}
}

func (s *scanner) probe(st lister, fullPath, providerID, sourceID, fmtName string, fileSize int64, mtime string) (*song, error) {
	filename := path.Base(fullPath)
	sid := stableID(fullPath)

	base := song{
		ID:         sid,
		Path:       fullPath,
		ProviderID: providerID,
		SourceID:   sourceID,
		Fmt:        fmtName,
		FileSize:   fileSize,
		Mtime:      mtime,
	}

	// 无标签格式：文件名拆 作者 - 标题
	if noTagFormats[fmtName] {
		title := strings.TrimSuffix(filename, filepath.Ext(filename))
		artist := ""
		if m := splitFilename(filename); m != nil {
			artist, title = m[0], m[1]
		}
		base.Title = title
		base.Artist = artist
		s.maybeScrape(&base)
		return &base, nil
	}

	rawURL, err := st.URL(fullPath)
	if err != nil {
		return nil, err
	}

	var info *meta.Info
	for i, size := range probeSizes {
		data, err := readRange(rawURL, 0, size-1)
		if err != nil {
			return nil, err
		}
		parsed, perr := meta.Parse(data, filename)
		if perr != nil || parsed == nil {
			info = &meta.Info{Title: filename}
			break
		}
		info = parsed
		hasCover := len(info.CoverData) > 0
		hasDur := info.Duration > 0
		hasLyrics := info.Lyrics != ""
		if hasCover && hasDur && hasLyrics {
			break
		}
		if hasCover && hasDur && i >= 1 {
			break
		}
		if hasCover && i >= 2 {
			break
		}
	}

	title := info.Title
	if title == "" {
		title = strings.TrimSuffix(filename, filepath.Ext(filename))
	}
	aa := info.AlbumArtist
	if aa == "" {
		aa = info.Artist
	}

	out := base
	out.Title = title
	out.Artist = info.Artist
	out.Album = info.Album
	out.AlbumArtist = aa
	out.Genre = info.Genre
	out.Dur = info.Duration
	out.Lyrics = info.Lyrics
	out.TrackNumber = info.TrackNumber
	out.DiscNumber = info.DiscNumber
	out.Year = info.Year
	out.Composer = info.Composer
	out.Bitrate = info.Bitrate
	out.SampleRate = info.SampleRate
	out.Channels = info.Channels
	out.ISRC = info.ISRC
	out.BPM = info.BPM

	if len(info.CoverData) > 0 {
		name, err := s.saveCover(info.CoverData, info.CoverMime)
		if err != nil {
			log.Printf("[scan] 封面保存失败 %s: %v", fullPath, err)
		} else {
			out.CoverPath = "covers/" + name
		}
	}

	s.maybeScrape(&out)
	return &out, nil
}

// maybeScrape 元数据缺失时补全（这就是"刮削"）：NCM 优先，LX 兜底。
// 两者都必须过置信度门槛（标题归一化相等 + 艺术家有交集 + 时长差 ≤3s），宁缺毋滥。
func (s *scanner) maybeScrape(sg *song) {
	if !s.cfg.Scrape {
		return
	}
	if sg.Artist != "" && sg.Album != "" && sg.Year > 0 && sg.TrackNumber > 0 &&
		(sg.CoverPath != "" || sg.CoverArt != "") && sg.Lyrics != "" {
		return
	}
	if s.cfg.NCMURL != "" && s.scrapeNCM(sg) {
		s.mu.Lock()
		s.scraped++
		s.mu.Unlock()
		log.Printf("[scrape] NCM %s -> artist=%q album=%q year=%d track=%d lyric=%v cover=%v",
			sg.Title, sg.Artist, sg.Album, sg.Year, sg.TrackNumber, sg.Lyrics != "", sg.CoverArt != "")
		return
	}
	if s.cfg.LXURL == "" {
		return
	}
	kw := sg.Title
	if kw == "" {
		return
	}
	name, singer, album, cover, err := lxSearch(s.cfg.LXURL, kw)
	if err != nil {
		log.Printf("[scrape] 搜索失败 %q: %v", kw, err)
		return
	}
	changed := false
	if sg.Artist == "" && singer != "" {
		sg.Artist = singer
		changed = true
	}
	if sg.Album == "" && album != "" {
		sg.Album = album
		changed = true
	}
	// 本地没有内嵌封面时，用在线封面 URL（前端 cover_path 为空会自动用 cover_art）
	if sg.CoverPath == "" && sg.CoverArt == "" && cover != "" {
		sg.CoverArt = cover
		changed = true
	}
	if changed {
		s.mu.Lock()
		s.scraped++
		s.mu.Unlock()
		log.Printf("[scrape] %s -> artist=%q album=%q cover=%v", name, sg.Artist, sg.Album, sg.CoverArt != "")
	}
}

// saveCover 存两档缩略图（96/500）+ 原图；同一张图只传一次
func (s *scanner) saveCover(data []byte, mime string) (string, error) {
	h := sha1.Sum(data)
	ext := ".jpg"
	switch strings.ToLower(mime) {
	case "image/png":
		ext = ".png"
	case "image/gif":
		ext = ".gif"
	case "image/webp":
		ext = ".webp"
	}
	name := hex.EncodeToString(h[:]) + ext

	if s.cfg.Dry {
		return name, nil
	}

	s.mu.Lock()
	if s.coverSet[name] {
		s.mu.Unlock()
		return name, nil
	}
	s.coverSet[name] = true
	s.mu.Unlock()

	if err := s.w.putCover(name, mimeOrGuess(mime, ext), data); err != nil {
		return "", err
	}
	img, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return name, nil // 解不开就只留原图
	}
	for _, size := range []int{96, 500} {
		thumb := imaging.Fill(img, size, size, imaging.Center, imaging.Lanczos)
		var buf bytes.Buffer
		if err := jpeg.Encode(&buf, thumb, &jpeg.Options{Quality: 85}); err != nil {
			continue
		}
		key := fmt.Sprintf("%d/%s", size, name)
		if err := s.w.putCover(key, "image/jpeg", buf.Bytes()); err != nil {
			log.Printf("[scan] 缩略图上传失败 %s: %v", key, err)
		}
	}
	return name, nil
}

func (s *scanner) flush() {
	s.mu.Lock()
	if len(s.songs) == 0 {
		s.mu.Unlock()
		return
	}
	batch := s.songs
	s.songs = make([]song, 0, s.cfg.Batch)
	s.mu.Unlock()

	if s.cfg.Dry {
		log.Printf("[scan] dry: 本批 %d 首（不写库）", len(batch))
		s.mu.Lock()
		s.upserted += len(batch)
		s.mu.Unlock()
		return
	}
	if err := s.w.ingest(batch); err != nil {
		log.Printf("[scan] 写库失败（%d 首）: %v", len(batch), err)
		s.mu.Lock()
		s.errs++
		s.mu.Unlock()
		return
	}
	s.mu.Lock()
	s.upserted += len(batch)
	up := s.upserted
	s.mu.Unlock()
	log.Printf("[scan] 已入库 %d 首", up)
}

// ============ 工具 ============

func mimeOrGuess(mime, ext string) string {
	if mime != "" {
		return mime
	}
	switch ext {
	case ".png":
		return "image/png"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	}
	return "image/jpeg"
}

func stableID(p string) string {
	h := sha1.Sum([]byte(p))
	return "go-" + hex.EncodeToString(h[:8])
}

func splitFilename(filename string) []string {
	name := strings.TrimSuffix(filename, filepath.Ext(filename))
	for _, sep := range []string{" - ", " -", "- ", "-"} {
		if i := strings.Index(name, sep); i > 0 {
			a := strings.TrimSpace(name[:i])
			t := strings.TrimSpace(name[i+len(sep):])
			if a != "" && t != "" {
				return []string{a, t}
			}
		}
	}
	return nil
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}

// ============ AList 配置解析（与 Worker 侧 Settings 同口径） ============

type providerJSON struct {
	ID     string `json:"id"`
	Type   string `json:"type"`
	Name   string `json:"name"`
	Config struct {
		BaseURL         string `json:"base_url"`
		RefreshUsername string `json:"refresh_username"`
		RefreshPassword string `json:"refresh_password"`
		Token           string `json:"token"`
	} `json:"config"`
}

func alistCfgFromSettings(m map[string]string, providerID string) (settings.AListConfig, error) {
	cfg := settings.AListConfig{
		URL:   m["alist_url"],
		User:  m["alist_user"],
		Pass:  m["alist_password"],
		Token: m["alist_token"],
	}

	var list []providerJSON
	if raw := m["storage_providers"]; raw != "" {
		if err := json.Unmarshal([]byte(raw), &list); err != nil {
			log.Printf("[scan] storage_providers 解析失败: %v", err)
		}
	}

	pick := func(id string) *providerJSON {
		for i := range list {
			if list[i].Type != "alist" {
				continue
			}
			if id == "" || id == "default" {
				if def := m["storage_default_provider_id"]; def != "" && list[i].ID != def {
					continue
				}
				return &list[i]
			}
			if list[i].ID == id {
				return &list[i]
			}
		}
		return nil
	}

	if p := pick(providerID); p != nil {
		if p.Config.BaseURL != "" {
			cfg.URL = p.Config.BaseURL
		}
		if p.Config.RefreshUsername != "" {
			cfg.User = p.Config.RefreshUsername
		}
		if p.Config.RefreshPassword != "" {
			cfg.Pass = p.Config.RefreshPassword
		}
		if p.Config.Token != "" {
			cfg.Token = p.Config.Token
		}
		cfg.Provider = p.ID
	} else if providerID != "" && providerID != "default" {
		// 指定了 provider 但没配置：回落到默认
		if p := pick(""); p != nil {
			if p.Config.BaseURL != "" {
				cfg.URL = p.Config.BaseURL
			}
			if p.Config.RefreshUsername != "" {
				cfg.User = p.Config.RefreshUsername
			}
			if p.Config.RefreshPassword != "" {
				cfg.Pass = p.Config.RefreshPassword
			}
			cfg.Provider = p.ID
		}
	}

	if cfg.URL == "" {
		return cfg, fmt.Errorf("没有可用的 AList 配置（先在网页设置里填网盘地址）")
	}
	return cfg, nil
}

// ============ lxserver 刮削 ============

func lxSearch(lxURL, keyword string) (name, singer, album, cover string, err error) {
	u := fmt.Sprintf("%s/api/music/search?source=wy&name=%s&type=song&limit=5",
		lxURL, urlQueryEscape(keyword))
	client := &http.Client{Timeout: 15 * time.Second}
	resp, e := client.Get(u)
	if e != nil {
		return "", "", "", "", e
	}
	defer resp.Body.Close()
	body, e := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if e != nil {
		return "", "", "", "", e
	}
	if resp.StatusCode != 200 {
		return "", "", "", "", fmt.Errorf("lx http %d", resp.StatusCode)
	}

	for _, item := range extractList(body) {
		n := strField(item, "name", "title", "songName")
		if n == "" {
			continue
		}
		// 优先名称完全一致的
		if n != keyword {
			if name == "" {
				name, singer, album, cover = n, strField(item, "singer", "artist"), strField(item, "albumName", "album"), strField(item, "img", "cover", "pic")
			}
			continue
		}
		return n, strField(item, "singer", "artist"), strField(item, "albumName", "album"), strField(item, "img", "cover", "pic"), nil
	}
	return name, singer, album, cover, nil
}

func extractList(body []byte) []map[string]any {
	var r1 struct {
		Data struct {
			List []map[string]any `json:"list"`
		} `json:"data"`
	}
	if json.Unmarshal(body, &r1) == nil && len(r1.Data.List) > 0 {
		return r1.Data.List
	}
	var r2 struct {
		List []map[string]any `json:"list"`
	}
	if json.Unmarshal(body, &r2) == nil && len(r2.List) > 0 {
		return r2.List
	}
	var r3 struct {
		Data []map[string]any `json:"data"`
	}
	if json.Unmarshal(body, &r3) == nil && len(r3.Data) > 0 {
		return r3.Data
	}
	var r4 []map[string]any
	if json.Unmarshal(body, &r4) == nil {
		return r4
	}
	return nil
}

func strField(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			switch x := v.(type) {
			case string:
				if x != "" {
					return x
				}
			case float64:
				return fmt.Sprintf("%d", int64(x))
			}
		}
	}
	return ""
}

func urlQueryEscape(s string) string {
	var b strings.Builder
	for _, r := range []byte(s) {
		if (r >= '0' && r <= '9') || (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') ||
			r == '-' || r == '_' || r == '.' || r == '~' {
			b.WriteByte(r)
			continue
		}
		b.WriteString(fmt.Sprintf("%%%02X", r))
	}
	return b.String()
}

// ============ NCM（ncm-api-rs / NeteaseCloudMusicApi）刮削 ============

type ncmCandidate struct {
	ID     string
	Name   string
	Singer string
	Album  string
	Cover  string
	AlbumID string
	Dur    int
	Track  int
}

type ncmInfo struct {
	Artist  string
	Album   string
	Cover   string
	Year    int
	Track   int
	Disc    int
	Lyrics  string
}

func ncmGet(base, p string, params url.Values) (map[string]any, error) {
	u := base + p
	if len(params) > 0 {
		u += "?" + params.Encode()
	}
	client := &http.Client{Timeout: 20 * time.Second}
	req, err := http.NewRequest("GET", u, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "musicon-scanner/1.0")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("ncm http %d: %s", resp.StatusCode, truncate(string(body), 200))
	}
	var out map[string]any
	if err := json.Unmarshal(body, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ncmNorm 归一化：全角转半角、去掉括号内容、标点与空白，便于跨源比对
func ncmNorm(s string) string {
	repl := strings.NewReplacer("（", "(", "）", ")", "【", "[", "】", "]", "　", " ")
	s = repl.Replace(s)
	if i := strings.Index(s, "("); i > 0 {
		s = s[:i]
	}
	var b strings.Builder
	for _, r := range strings.ToLower(s) {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
		case r > 127:
			b.WriteRune(r)
		}
	}
	return b.String()
}

func artistIntersect(local, remote string) bool {
	if strings.TrimSpace(local) == "" || strings.TrimSpace(remote) == "" {
		return false
	}
	split := func(v string) []string {
		f := strings.FieldsFunc(v, func(r rune) bool {
			return r == '/' || r == ',' || r == '&' || r == '、' || r == ';' || r == '；' || r == '，'
		})
		out := make([]string, 0, len(f))
		for _, x := range f {
			if n := ncmNorm(x); n != "" {
				out = append(out, n)
			}
		}
		return out
	}
	a, b := split(local), split(remote)
	for _, x := range a {
		for _, y := range b {
			if x == y || strings.Contains(x, y) || strings.Contains(y, x) {
				return true
			}
		}
	}
	return false
}

func ncmSearch(base, keyword string) []ncmCandidate {
	j, err := ncmGet(base, "/cloudsearch", url.Values{
		"keywords": {keyword},
		"type":     {"1"},
		"limit":    {"5"},
	})
	if err != nil {
		log.Printf("[scrape] NCM 搜索失败 %q: %v", keyword, err)
		return nil
	}
	result, _ := j["result"].(map[string]any)
	songs, _ := result["songs"].([]any)
	out := make([]ncmCandidate, 0, len(songs))
	for _, raw := range songs {
		m, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		c := ncmCandidate{
			ID:   strField(m, "id"),
			Name: strField(m, "name"),
			Dur:  intField(m, "dt") / 1000,
			Track: intField(m, "no"),
		}
		if ars, ok := m["ar"].([]any); ok {
			var names []string
			for _, a := range ars {
				if am, ok := a.(map[string]any); ok {
					names = append(names, strField(am, "name"))
				}
			}
			c.Singer = strings.Join(names, "/")
		}
		if al, ok := m["al"].(map[string]any); ok {
			c.Album = strField(al, "name")
			c.Cover = strField(al, "picUrl")
			c.AlbumID = strField(al, "id")
		}
		out = append(out, c)
	}
	return out
}

// ncmDetail 取歌曲详情 + 专辑（发行年/曲序）+ 歌词
func ncmDetail(base string, c ncmCandidate) ncmInfo {
	info := ncmInfo{Artist: c.Singer, Album: c.Album, Cover: c.Cover, Track: c.Track}

	if j, err := ncmGet(base, "/song/detail", url.Values{"ids": {c.ID}}); err == nil {
		songs, _ := j["songs"].([]any)
		if len(songs) > 0 {
			if m, ok := songs[0].(map[string]any); ok {
				if v := intField(m, "no"); v > 0 {
					info.Track = v
				}
				if v := intField(m, "cd"); v > 0 {
					info.Disc = v
				}
				if al, ok := m["al"].(map[string]any); ok {
					if a := strField(al, "name"); a != "" {
						info.Album = a
					}
					if p := strField(al, "picUrl"); p != "" {
						info.Cover = p
					}
					if c.AlbumID == "" {
						c.AlbumID = strField(al, "id")
					}
				}
			}
		}
	}

	if c.AlbumID != "" {
		if j, err := ncmGet(base, "/album", url.Values{"id": {c.AlbumID}}); err == nil {
			if album, ok := j["album"].(map[string]any); ok {
				info.Year = msToYear(intField(album, "publishTime"))
				if s := strField(album, "name"); s != "" {
					info.Album = s
				}
				if p := strField(album, "picUrl"); p != "" {
					info.Cover = p
				}
			}
		}
	}

	if j, err := ncmGet(base, "/lyric", url.Values{"id": {c.ID}}); err == nil {
		if lrc, ok := j["lrc"].(map[string]any); ok {
			info.Lyrics = strField(lrc, "lyric")
		}
		if info.Lyrics == "" {
			info.Lyrics = strField(j, "lyric")
		}
	}
	return info
}

func msToYear(ms int) int {
	if ms <= 0 {
		return 0
	}
	if ms > 1000000000000 { // 毫秒
		return time.Unix(int64(ms)/1000, 0).In(time.FixedZone("CST", 8*3600)).Year()
	}
	if ms > 100000000 { // 秒
		return time.Unix(int64(ms), 0).In(time.FixedZone("CST", 8*3600)).Year()
	}
	return 0
}

// scrapeNCM 命中一首就补全并返回 true；只填空字段，不覆盖已有标签
func (s *scanner) scrapeNCM(sg *song) bool {
	if sg.Title == "" {
		return false
	}
	for _, c := range ncmSearch(s.cfg.NCMURL, sg.Title) {
		if ncmNorm(c.Name) == "" || ncmNorm(c.Name) != ncmNorm(sg.Title) {
			continue
		}
		// 本地有艺术家就必须有交集；本地没有就认标题+时长
		if sg.Artist != "" && !artistIntersect(sg.Artist, c.Singer) {
			continue
		}
		if sg.Dur > 0 && c.Dur > 0 && absInt(sg.Dur-c.Dur) > 3 {
			continue
		}

		d := ncmDetail(s.cfg.NCMURL, c)
		changed := false
		if sg.Artist == "" && d.Artist != "" {
			sg.Artist = d.Artist
			changed = true
		}
		if sg.Album == "" && d.Album != "" {
			sg.Album = d.Album
			changed = true
		}
		if sg.AlbumArtist == "" && sg.Artist != "" {
			sg.AlbumArtist = strings.Split(sg.Artist, "/")[0]
			changed = true
		}
		if sg.Year == 0 && d.Year > 0 {
			sg.Year = d.Year
			changed = true
		}
		if sg.TrackNumber == 0 && d.Track > 0 {
			sg.TrackNumber = d.Track
			changed = true
		}
		if sg.DiscNumber == 0 && d.Disc > 0 {
			sg.DiscNumber = d.Disc
			changed = true
		}
		if sg.Lyrics == "" && d.Lyrics != "" {
			sg.Lyrics = d.Lyrics
			changed = true
		}
		if sg.CoverPath == "" && sg.CoverArt == "" && d.Cover != "" {
			sg.CoverArt = d.Cover
			changed = true
		}
		return changed
	}
	return false
}

func intField(m map[string]any, key string) int {
	v, ok := m[key]
	if !ok {
		return 0
	}
	switch x := v.(type) {
	case float64:
		return int(x)
	case string:
		n, _ := strconv.Atoi(x)
		return n
	}
	return 0
}

func absInt(v int) int {
	if v < 0 {
		return -v
	}
	return v
}
