package auth

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
)

func TestGDUTAuthConcurrentAccessRaceFree(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("ok"))
	}))
	defer srv.Close()

	a := NewGDUTAuthWithBaseURL(srv.URL)
	a.SetJSESSIONID("initial-session")

	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for j := 0; j < 50; j++ {
				switch (id + j) % 4 {
				case 0:
					a.SetJSESSIONID(fmt.Sprintf("sid-%d-%d", id, j))
				case 1:
					_ = a.IsLoggedIn()
				case 2:
					client := a.GetClient()
					resp, err := client.Get(srv.URL)
					if err == nil {
						_ = resp.Body.Close()
					}
				case 3:
					a.Logout()
				}
			}
		}(i)
	}
	wg.Wait()
}
