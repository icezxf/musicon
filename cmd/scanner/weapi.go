package main

// 网易云 weapi 加密（双层 AES-CBC + 无 padding RSA）——用于取歌手简介。
// 算法与 worker/src/ncm-weapi.ts 相同，照搬 ncm-api-rs 的 src/crypto.rs。

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

var (
	weapiIV     = []byte("0102030405060708")
	weapiPreset = []byte("0CoJUm6Qyw8W8jud")
	weapiN, _   = new(big.Int).SetString("00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7", 16)
	weapiE      = big.NewInt(65537)
	weapiBase62 = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
)

func weapiAESPlain(text string, key []byte) ([]byte, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	pad := aes.BlockSize - len(text)%aes.BlockSize
	data := []byte(text)
	for i := 0; i < pad; i++ {
		data = append(data, byte(pad))
	}
	out := make([]byte, len(data))
	cipher.NewCBCEncrypter(block, weapiIV).CryptBlocks(out, data)
	return []byte(base64.StdEncoding.EncodeToString(out)), nil
}

func weapiRandomKey(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	var sb strings.Builder
	for _, x := range b {
		sb.WriteByte(weapiBase62[int(x)%len(weapiBase62)])
	}
	return sb.String()
}

// textbook RSA: c = m^e mod n，输出与模数等长的 hex
func weapiRSA(reversed string) string {
	m := new(big.Int).SetBytes([]byte(reversed))
	c := new(big.Int).Exp(m, weapiE, weapiN)
	h := hex.EncodeToString(c.Bytes())
	for len(h) < 256 {
		h = "0" + h
	}
	return h
}

// sortJSONKeys 对 map 键排序（Go 的 json.Marshal(map) 已自动按 key 排序，直接用即可）
func weapiEncrypt(obj map[string]any) (params, encSecKey string, err error) {
	secret := weapiRandomKey(16)
	raw, err := json.Marshal(obj)
	if err != nil {
		return "", "", err
	}
	first, err := weapiAESPlain(string(raw), weapiPreset)
	if err != nil {
		return "", "", err
	}
	second, err := weapiAESPlain(string(first), []byte(secret))
	if err != nil {
		return "", "", err
	}
	rev := []byte(secret)
	for i, j := 0, len(rev)-1; i < j; i, j = i+1, j-1 {
		rev[i], rev[j] = rev[j], rev[i]
	}
	return string(second), weapiRSA(string(rev)), nil
}

// weapiPost 向 music.163.com/weapi<path> 发加密 POST
func weapiPost(path string, obj map[string]any) ([]byte, error) {
	params, encSecKey, err := weapiEncrypt(obj)
	if err != nil {
		return nil, err
	}
	form := url.Values{"params": {params}, "encSecKey": {encSecKey}}
	req, err := http.NewRequest("POST", "https://music.163.com/weapi"+path+"?csrf_token=", strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Referer", "https://music.163.com/")
	req.Header.Set("Origin", "https://music.163.com")
	req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36")
	client := &http.Client{Timeout: 20 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("weapi http %d", resp.StatusCode)
	}
	return io.ReadAll(io.LimitReader(resp.Body, 2<<20))
}

// ncmArtistDetail 取歌手简介：先明文搜索拿 id，再 weapi 取详情
func ncmArtistDetail(name string) (bio, pic string, err error) {
	// 1) 明文搜索拿 artist id
	searchURL := "https://music.163.com/api/search/get?s=" + url.QueryEscape(name) + "&type=100&limit=5"
	req, _ := http.NewRequest("GET", searchURL, nil)
	req.Header.Set("Referer", "https://music.163.com/")
	req.Header.Set("User-Agent", "Mozilla/5.0")
	client := &http.Client{Timeout: 15 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return "", "", err
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	resp.Body.Close()
	if err != nil {
		return "", "", err
	}
	var sr struct {
		Result struct {
			Artists []struct {
				ID     json.Number `json:"id"`
				Name   string      `json:"name"`
				PicURL string      `json:"picUrl"`
			} `json:"artists"`
		} `json:"result"`
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	if err := dec.Decode(&sr); err != nil {
		return "", "", err
	}
	var id string
	for _, a := range sr.Result.Artists {
		pic = a.PicURL
		if a.Name == name {
			id = a.ID.String()
			break
		}
		if id == "" {
			id = a.ID.String()
		}
	}
	if id == "" {
		return "", pic, fmt.Errorf("未找到歌手 %s", name)
	}

	// 2) weapi 取详情（head/info/get 含 briefDesc）
	data, err := weapiPost("/artist/head/info/get", map[string]any{"id": id})
	if err != nil {
		return "", pic, err
	}
	var dr struct {
		Code int `json:"code"`
		Data struct {
			Artist struct {
				BriefDesc string `json:"briefDesc"`
				ImgURL    string `json:"img1v1Url"`
			} `json:"artist"`
		} `json:"data"`
	}
	if err := json.Unmarshal(data, &dr); err != nil {
		return "", pic, err
	}
	if dr.Code != 200 {
		return "", pic, fmt.Errorf("artist detail code %d", dr.Code)
	}
	if pic == "" {
		pic = dr.Data.Artist.ImgURL
	}
	return dr.Data.Artist.BriefDesc, pic, nil
}

// 避免 sort 未使用（weapi 依赖 map 序列化稳定，Go 的 json.Marshal 已按键排序）
var _ = sort.Strings
