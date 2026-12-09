package main

import (
	"bytes"
	"coursework/internal/catalog"
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"golang.org/x/crypto/bcrypt"
)

func testServer(t *testing.T) *server {
	t.Helper()
	t.Setenv("COOKIE_SECURE", "false")
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	if _, err = db.Exec(catalog.Schema); err != nil {
		t.Fatal(err)
	}
	return newServer(db, nil)
}

func TestServerAccess(t *testing.T) {
	s := testServer(t)
	password := "unique password"
	request := func(method, path string, body any, cookie *http.Cookie, code int) *httptest.ResponseRecorder {
		t.Helper()
		payload, err := json.Marshal(body)
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest(method, path, bytes.NewReader(payload))
		if cookie != nil {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		s.api(w, r)
		if w.Code != code {
			t.Fatalf("%s %s: got %d want %d, response %s", method, path, w.Code, code, w.Body)
		}
		return w
	}
	credentials := func(login, pw string) any { return map[string]string{"login": login, "password": pw} }
	c := func(id int, action string) any { return map[string]any{"id": id, "action": action} }
	create := func(id int, mode string) any {
		return map[string]any{"id": id, "Algorithm": "Camellia", "Mode": mode, "Padding": "PKCS7"}
	}
	request("GET", "/api/chats", nil, nil, 401)
	request("GET", "/ws", nil, nil, 401)
	var cookies []*http.Cookie
	for _, login := range []string{"alice", "bob", "carol"} {
		request("POST", "/api/register", credentials(login, password), nil, 200)
		w := request("POST", "/api/login", credentials(login, password), nil, 200)
		session := w.Result().Cookies()[0]
		if !session.HttpOnly || session.SameSite != http.SameSiteStrictMode {
			t.Fatal("session cookie attributes")
		}
		cookies = append(cookies, session)
	}
	a, b, outsider := cookies[0], cookies[1], cookies[2]
	request("POST", "/api/register", credentials("ALICE", password), nil, 409)
	request("POST", "/api/login", credentials("alice", "wrong password"), nil, 401)
	var hash []byte
	if err := s.db.QueryRow("SELECT hash FROM users WHERE id=1").Scan(&hash); err != nil {
		t.Fatal(err)
	}
	if err := bcrypt.CompareHashAndPassword(hash, []byte(password)); err != nil {
		t.Fatal(err)
	}
	var key string
	if err := s.db.QueryRow("SELECT token FROM sessions WHERE user=1").Scan(&key); err != nil || key != catalog.Digest(a.Value) {
		t.Fatal("session token digest missing")
	}
	request("GET", "/api/users?login=BOB", nil, a, 200)
	request("POST", "/api/chats", create(2, "CTR"), a, 403)
	request("POST", "/api/contacts", c(2, "request"), a, 200)
	request("POST", "/api/contacts", c(1, "request"), b, 409)
	request("POST", "/api/contacts", c(2, "accept"), a, 409)
	request("POST", "/api/contacts", c(1, "reject"), b, 200)
	request("POST", "/api/contacts", c(2, "request"), a, 200)
	request("POST", "/api/contacts", c(1, "accept"), b, 200)
	request("POST", "/api/chats", create(2, "bad"), a, 400)
	w := request("POST", "/api/chats", create(2, "CTR"), a, 200)
	var info struct{ ID string }
	if err := json.Unmarshal(w.Body.Bytes(), &info); err != nil || info.ID == "" {
		t.Fatal("missing chat ID")
	}
	if _, err := s.relay.lookup(3, info.ID); err != sql.ErrNoRows {
		t.Fatalf("unauthorized chat access: %v", err)
	}
	payload := map[string]string{"id": info.ID}
	request("POST", "/api/close", payload, outsider, 404)
	w = request("GET", "/api/chats", nil, outsider, 200)
	if w.Body.String() != "[]\n" {
		t.Fatal("chat leaked to outsider")
	}
	request("POST", "/api/close", payload, b, 200)
	request("POST", "/api/close", payload, a, 404)
	request("POST", "/api/contacts", c(2, "remove"), a, 200)
	request("POST", "/api/chats", create(2, "CTR"), a, 403)
	request("POST", "/api/direct", c(2, ""), nil, 401)
	request("POST", "/api/direct", c(1, ""), a, 400)
	request("POST", "/api/direct", map[string]any{"id": 99999}, a, 404)
	direct := request("POST", "/api/direct", map[string]any{"id": 2}, a, 200).Body.String()
	reused := request("POST", "/api/direct", map[string]any{"id": 1}, b, 200).Body.String()
	if direct != reused {
		t.Fatal("the other participant did not open the same direct conversation")
	}
	request("POST", "/api/logout", nil, a, 200)
	request("GET", "/api/me", nil, a, 401)
}

func TestForeignOrigin(t *testing.T) {
	s := testServer(t)
	r := httptest.NewRequest(http.MethodPost, "http://localhost:5173/api/login", nil)
	r.Header.Set("Origin", "http://remote.example")
	w := httptest.NewRecorder()
	s.api(w, r)
	if w.Code != http.StatusForbidden {
		t.Fatalf("got %d", w.Code)
	}
}
