package app

import (
	"embed"
	"io/fs"
	"log"
	"os"
	"path/filepath"
)

//go:embed all:bundled_plugins
var bundledPluginsFS embed.FS

// unpackBundledPlugins copies embedded plugins into dir when not yet present,
// so the app ships with them ready to use on first launch without overwriting
// user-installed or edited copies.
func unpackBundledPlugins(dir string) {
	entries, err := bundledPluginsFS.ReadDir("bundled_plugins")
	if err != nil {
		return
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		id := entry.Name()
		destRoot := filepath.Join(dir, id)
		if _, err := os.Stat(filepath.Join(destRoot, "plugin.json")); err == nil {
			continue
		}
		srcRoot := "bundled_plugins/" + id
		err := fs.WalkDir(bundledPluginsFS, srcRoot, func(path string, d fs.DirEntry, walkErr error) error {
			if walkErr != nil {
				return walkErr
			}
			rel, err := filepath.Rel(srcRoot, path)
			if err != nil {
				return err
			}
			target := filepath.Join(destRoot, filepath.FromSlash(rel))
			if d.IsDir() {
				return os.MkdirAll(target, 0o755)
			}
			data, err := bundledPluginsFS.ReadFile(path)
			if err != nil {
				return err
			}
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			return os.WriteFile(target, data, 0o644)
		})
		if err != nil {
			log.Printf("bundled plugin %s: %v", id, err)
		}
	}
}
