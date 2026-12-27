//go:build darwin

package netproxy

import (
	"context"
	"os/exec"
	"time"
)

// readSystemProxy reads macOS system proxy settings via scutil.
func readSystemProxy() SystemProxy {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/usr/sbin/scutil", "--proxy").Output()
	if err != nil {
		return SystemProxy{}
	}
	return parseDarwinScutil(string(out))
}
