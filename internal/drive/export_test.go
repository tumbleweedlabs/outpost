package drive

// StopBackgroundScanForTest halts the background filesystem watcher and waits
// for all scan goroutines to exit so tests exercising pre-reconcile on-disk
// drift do not race against fsnotify sweeps.
func (s *Service) StopBackgroundScanForTest() {
	s.scanMu.Lock()
	if s.scanCancel != nil {
		s.scanCancel()
		s.scanCancel = nil
	}
	s.scanMu.Unlock()
	s.scanWG.Wait()
}
