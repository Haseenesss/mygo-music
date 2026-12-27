//go:build windows

package netproxy

import "golang.org/x/sys/windows/registry"

// readSystemProxy reads the current user's Windows Internet Settings proxy.
func readSystemProxy() SystemProxy {
	key, err := registry.OpenKey(
		registry.CURRENT_USER,
		`Software\Microsoft\Windows\CurrentVersion\Internet Settings`,
		registry.QUERY_VALUE,
	)
	if err != nil {
		return SystemProxy{}
	}
	defer key.Close()

	enabled, _, err := key.GetIntegerValue("ProxyEnable")
	if err != nil || enabled == 0 {
		return SystemProxy{}
	}
	server, _, err := key.GetStringValue("ProxyServer")
	if err != nil || server == "" {
		return SystemProxy{}
	}
	override, _, _ := key.GetStringValue("ProxyOverride")
	return parseWindowsProxy(server, override)
}
