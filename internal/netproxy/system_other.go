//go:build !windows && !darwin

package netproxy

func readSystemProxy() SystemProxy {
	return SystemProxy{}
}
