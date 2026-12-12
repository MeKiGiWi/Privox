package main

import (
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"coursework/internal/catalog"
	amqp "github.com/rabbitmq/amqp091-go"
	_ "modernc.org/sqlite"
)

type server struct {
	db      *sql.DB
	catalog *catalog.Catalog
	broker  *amqp.Connection
	relay   *relayState
}

func newServer(db *sql.DB, broker *amqp.Connection) *server {
	s := &server{db: db, catalog: catalog.NewWithRepository(catalog.NewSQLiteRepository(db)), broker: broker}
	s.relay = newRelayState(db, broker, s.catalog)
	return s
}

func jsonOut(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}
func bad(w http.ResponseWriter, status int, msg string) {
	codes := map[int]string{400: "invalid_input", 401: "unauthenticated", 403: "forbidden", 404: "not_found", 409: "conflict", 503: "unavailable"}
	code := codes[status]
	if code == "" {
		code = "internal"
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	jsonOut(w, map[string]string{"code": code, "error": msg})
}
func read(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 8192)
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(v); err != nil || decoder.Decode(new(any)) != io.EOF {
		bad(w, 400, "Некорректный запрос")
		return false
	}
	return true
}
func sameOrigin(r *http.Request) bool {
	raw := r.Header.Get("Origin")
	if raw == "" {
		return true
	}
	origin, err := url.Parse(raw)
	return err == nil && origin.Host == r.Host && (origin.Scheme == "http" || origin.Scheme == "https")
}
func (s *server) auth(r *http.Request) (int, string) {
	c, err := r.Cookie("session")
	if err != nil {
		return 0, ""
	}
	return s.catalog.Authenticate(c.Value)
}
func failure(w http.ResponseWriter, err error) {
	switch err {
	case catalog.ErrInvalid:
		bad(w, 400, "Некорректный запрос")
	case catalog.ErrUnauthorized:
		bad(w, 401, "Неверный логин или пароль")
	case catalog.ErrForbidden:
		bad(w, 403, "Действие запрещено")
	case catalog.ErrNotFound:
		bad(w, 404, "Не найдено")
	case catalog.ErrConflict:
		bad(w, 409, "Действие недоступно")
	default:
		bad(w, 500, "Внутренняя ошибка")
	}
}
func secureCookie() bool { return os.Getenv("COOKIE_SECURE") == "true" }
func (s *server) api(w http.ResponseWriter, r *http.Request) {
	if !sameOrigin(r) {
		bad(w, 403, "Недопустимый origin")
		return
	}
	route := r.Method + " " + r.URL.Path
	if route == "GET /health" {
		if s.broker == nil || s.broker.IsClosed() {
			bad(w, 503, "RabbitMQ unavailable")
			return
		}
		jsonOut(w, true)
		return
	}
	if route == "POST /api/register" || route == "POST /api/login" {
		var v struct{ Login, Password string }
		if !read(w, r, &v) {
			return
		}
		if route == "POST /api/register" {
			if err := s.catalog.Register(v.Login, v.Password); err != nil {
				failure(w, err)
				return
			}
			jsonOut(w, true)
			return
		}
		if !catalog.LoginValid(strings.ToLower(strings.TrimSpace(v.Login))) || len(v.Password) < 8 || len(v.Password) > 72 {
			bad(w, 400, "Некорректные учётные данные")
			return
		}
		value, expiry, err := s.catalog.Login(v.Login, v.Password)
		if err != nil {
			failure(w, err)
			return
		}
		http.SetCookie(w, &http.Cookie{Name: "session", Value: value, Path: "/", Expires: expiry, HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: secureCookie()})
		jsonOut(w, true)
		return
	}
	id, key := s.auth(r)
	if id == 0 {
		bad(w, 401, "Войдите в аккаунт")
		return
	}
	if route == "GET /ws" {
		s.socket(w, r, id, key)
		return
	}
	switch route {
	case "POST /api/logout":
		if err := s.catalog.Logout(key); err != nil {
			failure(w, err)
			return
		}
		s.relay.logout(id, key)
		http.SetCookie(w, &http.Cookie{Name: "session", Path: "/", MaxAge: -1, HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: secureCookie()})
		jsonOut(w, true)
	case "GET /api/me":
		v, err := s.catalog.Me(id)
		if err != nil {
			failure(w, err)
			return
		}
		jsonOut(w, v)
	case "GET /api/users":
		v, err := s.catalog.FindUser(id, r.URL.Query().Get("login"))
		if err != nil {
			failure(w, err)
			return
		}
		jsonOut(w, v)
	case "GET /api/contacts":
		v, err := s.catalog.Contacts(id)
		if err != nil {
			failure(w, err)
			return
		}
		jsonOut(w, v)
	case "POST /api/contacts":
		var v struct {
			ID     int
			Action string
		}
		if !read(w, r, &v) {
			return
		}
		other, err := s.catalog.ContactAction(id, v.ID, v.Action)
		if err != nil {
			failure(w, err)
			return
		}
		s.relay.notify(id, other)
		jsonOut(w, true)
	case "GET /api/chats":
		v, err := s.catalog.Chats(id)
		if err != nil {
			failure(w, err)
			return
		}
		jsonOut(w, v)
	case "POST /api/direct":
		var v struct{ ID int }
		if !read(w, r, &v) {
			return
		}
		chatID, created, err := s.catalog.Direct(id, v.ID)
		if err != nil {
			failure(w, err)
			return
		}
		if created {
			s.relay.notify(id, v.ID)
		}
		jsonOut(w, map[string]string{"id": chatID})
	case "POST /api/chats":
		var v struct {
			ID                       int
			Algorithm, Mode, Padding string
		}
		if !read(w, r, &v) {
			return
		}
		chatID, err := s.catalog.CreateChat(id, v.ID, v.Algorithm, v.Mode, v.Padding)
		if err != nil {
			failure(w, err)
			return
		}
		s.relay.notify(id, v.ID)
		jsonOut(w, map[string]string{"id": chatID})
	case "POST /api/close":
		var v struct{ ID string }
		if !read(w, r, &v) {
			return
		}
		c, err := s.catalog.Close(id, v.ID)
		if err != nil {
			failure(w, err)
			return
		}
		s.relay.close(c)
		jsonOut(w, true)
	case "POST /api/offline-key":
		var v struct{ Public string }
		if !read(w, r, &v) {
			return
		}
		if !validHex(v.Public, 256) {
			bad(w, 400, "Неверный открытый ключ")
			return
		}
		ids, err := s.catalog.RegisterOffline(id, v.Public)
		if err != nil {
			failure(w, err)
			return
		}
		s.relay.notify(ids...)
		jsonOut(w, true)
	default:
		bad(w, 404, "Не найдено")
	}
}

func main() {
	dbPath := os.Getenv("DB_PATH")
	if dbPath == "" {
		dbPath = "messenger.sqlite"
	}
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		log.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	if _, err = db.Exec(catalog.Schema); err != nil {
		log.Fatal(err)
	}
	rabbit := os.Getenv("AMQP_URL")
	if rabbit == "" {
		rabbit = "amqp://guest:guest@localhost:5672/"
	}
	broker, err := amqp.Dial(rabbit)
	if err != nil {
		log.Fatal("RabbitMQ unavailable")
	}
	defer broker.Close()
	go func() { <-broker.NotifyClose(make(chan *amqp.Error, 1)); log.Fatal("RabbitMQ connection closed") }()
	addr := os.Getenv("ADDR")
	if addr == "" {
		addr = ":8080"
	}
	svc := http.Server{Addr: addr, Handler: http.HandlerFunc(newServer(db, broker).api), ReadHeaderTimeout: 5 * time.Second}
	log.Print("Listening on ", addr)
	if err = svc.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
