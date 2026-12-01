package ws_test

import "net/http"

func newTestWSMux(hub interface{ ServeWS(http.ResponseWriter, *http.Request) }) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /v1/calls/{id}/stream", hub.ServeWS)
	return mux
}
