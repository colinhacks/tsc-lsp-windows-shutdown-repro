package lsp

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime/pprof"
	"time"
)

// startShutdownDump writes every goroutine's stack to $TSC_GOROUTINE_DUMP_DIR
// if shutdown is still running after 5 s. The returned func stops the timer.
func startShutdownDump() func() {
	timer := time.AfterFunc(5*time.Second, func() {
		name := filepath.Join(os.Getenv("TSC_GOROUTINE_DUMP_DIR"), fmt.Sprintf("tsc-%d-goroutines.txt", os.Getpid()))
		f, err := os.Create(name)
		if err != nil {
			return
		}
		_ = pprof.Lookup("goroutine").WriteTo(f, 2)
		_ = f.Close()
	})
	return func() { timer.Stop() }
}
