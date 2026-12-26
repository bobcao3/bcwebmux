//go:build !unix

package daemon

import "net"

func VerifySocketDir(_ string) error { return nil }

func verifyPeerCred(_ net.Conn, _ string) error { return nil }
