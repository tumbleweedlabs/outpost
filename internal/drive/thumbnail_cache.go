package drive

import (
	"container/list"
	"encoding/hex"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// The version is part of every cache key. Bump it when thumbnail pixels or
// encoding change. Provisional keys hold the SHA-256 key after the first read.
const thumbnailCachePrefix = "thumb-v1-"

// Charge at least a disk block per entry to bound cache bookkeeping as well
// as image data. Recency survives a restart via the files' modification times.
const cacheMinEntryBytes int64 = 4096

type previewCache struct {
	dir   string
	limit int64
	mu    sync.Mutex
	size  int64
	lru   list.List
	index map[string]*list.Element
}

type previewCacheEntry struct {
	key     string
	size    int64
	touched time.Time
}

func openPreviewCache(dir string, limit int64) (*previewCache, error) {
	cache := &previewCache{dir: dir, limit: limit, index: make(map[string]*list.Element)}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return cache, err
	}
	files, err := os.ReadDir(dir)
	if err != nil {
		return cache, err
	}
	var entries []previewCacheEntry
	for _, file := range files {
		if strings.HasPrefix(file.Name(), ".thumb-tmp-") {
			_ = os.Remove(filepath.Join(dir, file.Name()))
			continue
		}
		if !strings.HasPrefix(file.Name(), "thumb-") || !file.Type().IsRegular() {
			continue
		}
		if info, err := file.Info(); err == nil {
			entries = append(entries, previewCacheEntry{
				key: info.Name(), size: max(info.Size(), cacheMinEntryBytes), touched: info.ModTime(),
			})
		}
	}
	slices.SortStableFunc(entries, func(a, b previewCacheEntry) int { return a.touched.Compare(b.touched) })
	for _, entry := range entries {
		cache.add(entry)
	}
	cache.evict(0)
	return cache, nil
}

func (c *previewCache) add(entry previewCacheEntry) {
	c.index[entry.key] = c.lru.PushBack(entry)
	c.size += entry.size
}

func (c *previewCache) forget(element *list.Element) {
	entry := element.Value.(previewCacheEntry)
	c.size -= entry.size
	delete(c.index, entry.key)
	c.lru.Remove(element)
}

func (c *previewCache) read(key string) []byte {
	element := c.index[key]
	if element == nil {
		return nil
	}
	path := filepath.Join(c.dir, key)
	data, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			c.forget(element)
		}
		return nil
	}
	now := time.Now()
	_ = os.Chtimes(path, now, now)
	c.lru.MoveToBack(element)
	return data
}

func (c *previewCache) get(source thumbnailSource) *Thumbnail {
	c.mu.Lock()
	defer c.mu.Unlock()
	hash := source.hash
	if hash == "" {
		if source.alias == "" {
			return nil
		}
		ref := c.read(source.alias)
		if len(ref) != 64 {
			return nil
		}
		if _, err := hex.DecodeString(string(ref)); err != nil {
			return nil
		}
		hash = string(ref)
	}
	data := c.read(thumbnailCachePrefix + hash)
	if len(data) < 8 {
		return nil
	}
	mediaType := "image/png"
	if data[0] == 0xff && data[1] == 0xd8 {
		mediaType = "image/jpeg"
	}
	return &Thumbnail{Bytes: data, MediaType: mediaType, ETag: `"` + thumbnailCachePrefix + hash + `"`}
}

func (c *previewCache) evict(additional int64) bool {
	for c.size+additional > c.limit {
		element := c.lru.Front()
		if element == nil {
			return false
		}
		if err := os.Remove(filepath.Join(c.dir, element.Value.(previewCacheEntry).key)); err != nil && !os.IsNotExist(err) {
			return false
		}
		c.forget(element)
	}
	return true
}

func (c *previewCache) put(source thumbnailSource, hash string, data []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.write(thumbnailCachePrefix+hash, data) && source.alias != "" && max(int64(len(data)), cacheMinEntryBytes)+cacheMinEntryBytes <= c.limit {
		c.write(source.alias, []byte(hash))
	}
}

func (c *previewCache) write(key string, data []byte) bool {
	if c.index[key] != nil && c.read(key) != nil {
		return true
	}
	size := max(int64(len(data)), cacheMinEntryBytes)
	if size > c.limit || !c.evict(size) {
		return false
	}
	file, err := os.CreateTemp(c.dir, ".thumb-tmp-")
	if err != nil {
		return false
	}
	defer os.Remove(file.Name())
	_, writeErr := file.Write(data)
	closeErr := file.Close()
	if writeErr != nil || closeErr != nil || os.Rename(file.Name(), filepath.Join(c.dir, key)) != nil {
		return false
	}
	if existing := c.index[key]; existing != nil {
		c.forget(existing)
	}
	c.add(previewCacheEntry{key: key, size: size})
	return true
}
