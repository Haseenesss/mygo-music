package netproxy

import (
	"errors"
	"net"
	"net/url"
	"strconv"
	"strings"
)

// SystemProxy holds the proxy endpoints and bypass patterns read from the OS.
type SystemProxy struct {
	HTTP   string
	HTTPS  string
	SOCKS  string
	Bypass []string
}

// Active reports whether any system proxy endpoint is configured.
func (s SystemProxy) Active() bool {
	return s.HTTP != "" || s.HTTPS != "" || s.SOCKS != ""
}

// Summary returns the primary proxy URL for display, or empty if none is set.
func (s SystemProxy) Summary() string {
	switch {
	case s.HTTPS != "":
		return s.HTTPS
	case s.HTTP != "":
		return s.HTTP
	case s.SOCKS != "":
		return s.SOCKS
	default:
		return ""
	}
}

// ParseURL parses and normalizes a user-supplied proxy address.
// Bare host:port (e.g. "127.0.0.1:7890") and ":7890" default to http://.
func ParseURL(raw string) (*url.URL, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, errors.New("proxy address is empty")
	}
	if strings.HasPrefix(s, ":") {
		s = "http://127.0.0.1" + s
	} else if !strings.Contains(s, "://") {
		s = "http://" + s
	}
	u, err := url.Parse(s)
	if err != nil {
		return nil, err
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "http", "https", "socks5", "socks5h":
		u.Scheme = scheme
	default:
		return nil, errors.New("proxy scheme must be http, https, or socks5")
	}
	if u.Hostname() == "" {
		return nil, errors.New("proxy address is missing a host")
	}
	if p := u.Port(); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil || n < 1 || n > 65535 {
			return nil, errors.New("proxy port must be between 1 and 65535")
		}
	}
	if strings.ContainsAny(u.Host, " \t\r\n") {
		return nil, errors.New("proxy host contains whitespace")
	}
	return u, nil
}

// isLoopback reports whether host points to the local machine.
func isLoopback(host string) bool {
	h := strings.TrimSpace(host)
	h = strings.TrimPrefix(h, "[")
	h = strings.TrimSuffix(h, "]")
	if h == "" {
		return false
	}
	lower := strings.ToLower(h)
	if lower == "localhost" || strings.HasSuffix(lower, ".localhost") {
		return true
	}
	if ip := net.ParseIP(h); ip != nil {
		return ip.IsLoopback()
	}
	return false
}

// matchesBypass reports whether host should bypass the proxy according to patterns.
func matchesBypass(host string, patterns []string) bool {
	if isLoopback(host) {
		return true
	}
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	h = strings.TrimPrefix(h, "[")
	h = strings.TrimSuffix(h, "]")
	if h == "" {
		return false
	}
	ip := net.ParseIP(h)
	for _, raw := range patterns {
		p := strings.ToLower(strings.TrimSpace(raw))
		if p == "" {
			continue
		}
		if p == "*" {
			return true
		}
		if p == "<local>" {
			if ip == nil && !strings.Contains(h, ".") {
				return true
			}
			continue
		}
		// Strip optional port from pattern (e.g. "localhost:8080").
		if !strings.Contains(p, "/") && strings.Count(p, ":") == 1 {
			if ph, _, ok := strings.Cut(p, ":"); ok && ph != "" {
				p = ph
			}
		}
		if ip != nil && strings.Contains(p, "/") {
			if matchCIDR(ip, p) {
				return true
			}
			continue
		}
		if strings.HasPrefix(p, "*.") {
			suffix := p[1:] // ".example.com"
			if strings.HasSuffix(h, suffix) || h == p[2:] {
				return true
			}
			continue
		}
		if strings.HasPrefix(p, ".") {
			if strings.HasSuffix(h, p) || h == p[1:] {
				return true
			}
			continue
		}
		if strings.Contains(p, "*") {
			if matchWildcard(h, p) {
				return true
			}
			continue
		}
		if h == p {
			return true
		}
	}
	return false
}

// matchCIDR checks ip against standard CIDR ("10.0.0.0/8") and macOS short
// forms ("169.254/16", "10/8").
func matchCIDR(ip net.IP, cidr string) bool {
	addr, mask, ok := strings.Cut(cidr, "/")
	if !ok {
		return false
	}
	if !strings.Contains(addr, ":") {
		parts := strings.Split(addr, ".")
		for len(parts) < 4 {
			parts = append(parts, "0")
		}
		addr = strings.Join(parts, ".")
	}
	_, network, err := net.ParseCIDR(addr + "/" + mask)
	if err != nil {
		return false
	}
	return network.Contains(ip)
}

func matchWildcard(s, pattern string) bool {
	parts := strings.Split(pattern, "*")
	if !strings.HasPrefix(s, parts[0]) {
		return false
	}
	s = s[len(parts[0]):]
	for i := 1; i < len(parts)-1; i++ {
		idx := strings.Index(s, parts[i])
		if idx < 0 {
			return false
		}
		s = s[idx+len(parts[i]):]
	}
	return strings.HasSuffix(s, parts[len(parts)-1])
}

// parseWindowsProxy parses Windows Internet Settings ProxyServer and ProxyOverride.
func parseWindowsProxy(proxyServer, proxyOverride string) SystemProxy {
	var sp SystemProxy
	server := strings.TrimSpace(proxyServer)
	if server == "" {
		return sp
	}
	if !strings.Contains(server, "=") {
		if u, err := ParseURL(server); err == nil {
			s := u.String()
			if u.Scheme == "socks5" || u.Scheme == "socks5h" {
				sp.SOCKS = s
			} else {
				sp.HTTP = s
				sp.HTTPS = s
			}
		}
	} else {
		for _, entry := range strings.Split(server, ";") {
			entry = strings.TrimSpace(entry)
			if entry == "" {
				continue
			}
			proto, val, ok := strings.Cut(entry, "=")
			if !ok {
				continue
			}
			proto = strings.ToLower(strings.TrimSpace(proto))
			val = strings.TrimSpace(val)
			if val == "" {
				continue
			}
			switch proto {
			case "http":
				if u, err := ParseURL(val); err == nil {
					sp.HTTP = u.String()
				}
			case "https":
				if u, err := ParseURL(val); err == nil {
					sp.HTTPS = u.String()
				}
			case "socks":
				if !strings.Contains(val, "://") {
					val = "socks5://" + val
				}
				if u, err := ParseURL(val); err == nil {
					sp.SOCKS = u.String()
				}
			}
		}
	}
	for _, entry := range strings.Split(proxyOverride, ";") {
		if e := strings.TrimSpace(entry); e != "" {
			sp.Bypass = append(sp.Bypass, e)
		}
	}
	return sp
}

// parseDarwinScutil parses the output of `scutil --proxy`.
func parseDarwinScutil(output string) SystemProxy {
	var sp SystemProxy
	vals := map[string]string{}
	inExceptions := false
	for _, rawLine := range strings.Split(output, "\n") {
		line := strings.TrimSpace(rawLine)
		if line == "" {
			continue
		}
		if inExceptions {
			if line == "}" {
				inExceptions = false
				continue
			}
			if _, val, ok := strings.Cut(line, ":"); ok {
				if v := strings.TrimSpace(val); v != "" {
					sp.Bypass = append(sp.Bypass, v)
				}
			}
			continue
		}
		if strings.HasPrefix(line, "ExceptionsList") && strings.Contains(line, "{") {
			inExceptions = true
			continue
		}
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		vals[strings.TrimSpace(k)] = strings.TrimSpace(v)
	}
	if vals["HTTPEnable"] == "1" && vals["HTTPProxy"] != "" {
		sp.HTTP = hostPortURL("http", vals["HTTPProxy"], vals["HTTPPort"])
	}
	if vals["HTTPSEnable"] == "1" && vals["HTTPSProxy"] != "" {
		sp.HTTPS = hostPortURL("http", vals["HTTPSProxy"], vals["HTTPSPort"])
	}
	if vals["SOCKSEnable"] == "1" && vals["SOCKSProxy"] != "" {
		sp.SOCKS = hostPortURL("socks5", vals["SOCKSProxy"], vals["SOCKSPort"])
	}
	return sp
}

func hostPortURL(scheme, host, port string) string {
	host = strings.TrimSpace(host)
	port = strings.TrimSpace(port)
	if host == "" {
		return ""
	}
	raw := scheme + "://" + host
	if port != "" && port != "0" {
		raw = scheme + "://" + net.JoinHostPort(host, port)
	}
	u, err := ParseURL(raw)
	if err != nil {
		return ""
	}
	return u.String()
}
