package app

import (
	"embed"
	"encoding/json"
	"io/fs"
	"log"
	"os"
	"path/filepath"

	"mygo-music/internal/plugin"
)

//go:embed all:bundled_plugins
var bundledPluginsFS embed.FS

// unpackBundledPlugins copies the embedded plugins into dir: those not there
// yet, and those whose bundled version is later than the copy that is, so a
// fix to one of them reaches the listener with the app. A copy installed from
// a repository of its own, with an origin.json, is left alone.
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
		if !bundledNewer(destRoot, id) {
			continue
		}
		if err := copyBundled(destRoot, id); err != nil {
			log.Printf("bundled plugin %s: %v", id, err)
		}
	}
}

// bundledNewer reports whether the plugin in destRoot should be placed anew
// from the bundled one: there's none there, or its manifest is of an earlier
// version. One from elsewhere, with an origin.json, isn't the bundle's to
// replace.
func bundledNewer(destRoot, id string) bool {
	if _, err := os.Stat(filepath.Join(destRoot, "origin.json")); err == nil {
		return false
	}
	have, err := manifestVersion(filepath.Join(destRoot, "plugin.json"))
	if err != nil {
		// Nothing there yet, or nothing to say which version it is.
		return true
	}
	b, err := bundledPluginsFS.ReadFile("bundled_plugins/" + id + "/plugin.json")
	if err != nil {
		return false
	}
	want := versionOf(b)
	return want != "" && want != have && plugin.IsNewer(want, have)
}

func manifestVersion(path string) (string, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	return versionOf(b), nil
}

func versionOf(manifest []byte) string {
	var m struct {
		Version string `json:"version"`
	}
	if err := json.Unmarshal(manifest, &m); err != nil {
		return ""
	}
	return m.Version
}

// copyBundled writes the bundled plugin into a folder beside destRoot and puts
// it in place only once all of it is written: a copy half made would load as a
// plugin missing files.
func copyBundled(destRoot, id string) error {
	tmp := destRoot + ".new"
	_ = os.RemoveAll(tmp)
	srcRoot := "bundled_plugins/" + id
	err := fs.WalkDir(bundledPluginsFS, srcRoot, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		rel, err := filepath.Rel(srcRoot, path)
		if err != nil {
			return err
		}
		if rel == "." {
			return os.MkdirAll(tmp, 0o755)
		}
		target := filepath.Join(tmp, filepath.FromSlash(rel))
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
		_ = os.RemoveAll(tmp)
		return err
	}
	old := destRoot + ".old"
	_ = os.RemoveAll(old)
	had := false
	if _, err := os.Stat(destRoot); err == nil {
		if err := os.Rename(destRoot, old); err != nil {
			_ = os.RemoveAll(tmp)
			return err
		}
		had = true
	}
	if err := os.Rename(tmp, destRoot); err != nil {
		if had {
			_ = os.Rename(old, destRoot)
		}
		_ = os.RemoveAll(tmp)
		return err
	}
	if had {
		_ = os.RemoveAll(old)
	}
	return nil
}
