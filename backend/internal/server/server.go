package server

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"strings"

	"coursework/internal/store"

	amqp "github.com/rabbitmq/amqp091-go"
)

type Server struct {
	store *store.Store
	relay *relayState
}

func New(storage *store.Store, broker *amqp.Connection) *Server {
	return &Server{store: storage, relay: newRelayState(broker)}
}

func (s *Server) Routes() http.Handler {
	routes := map[string]http.HandlerFunc{
		"GET /health":        s.health,
		"POST /api/register": s.register,
		"POST /api/login":    s.login,
		"POST /api/logout":   s.requireAuth(s.logout),
		"GET /api/me":        s.requireAuth(s.me),
		"GET /api/users":     s.requireAuth(s.users),
		"GET /api/contacts":  s.requireAuth(s.contacts),
		"POST /api/contacts": s.requireAuth(s.contactAction),
		"GET /api/chats":     s.requireAuth(s.chats),
		"POST /api/chats":    s.requireAuth(s.createChat),
		"POST /api/close":    s.requireAuth(s.closeChat),
		"GET /ws":            s.requireAuth(s.socket),
	}
	notFound := s.requireAuth(func(w http.ResponseWriter, r *http.Request, _ int, _ string) {
		bad(w, 404, "Не найдено")
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !sameOrigin(r) {
			bad(w, 403, "Недопустимый origin")
			return
		}
		handler := routes[r.Method+" "+r.URL.Path]
		if handler == nil {
			handler = notFound
		}
		handler(w, r)
	})
}

func (s *Server) requireAuth(next func(http.ResponseWriter, *http.Request, int, string)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, key := s.auth(r)
		if id == 0 {
			bad(w, 401, "Войдите в аккаунт")
			return
		}
		next(w, r, id, key)
	}
}

func (s *Server) health(w http.ResponseWriter, r *http.Request) {
	if s.relay.broker == nil || s.relay.broker.IsClosed() {
		bad(w, 503, "RabbitMQ unavailable")
		return
	}
	jsonOut(w, true)
}

func (s *Server) auth(r *http.Request) (int, string) {
	if authorization := r.Header.Get("Authorization"); strings.HasPrefix(authorization, "Bearer ") {
		return s.store.Authenticate(strings.TrimPrefix(authorization, "Bearer "))
	}
	if r.URL.Path == "/ws" {
		if token := r.URL.Query().Get("session"); token != "" {
			return s.store.Authenticate(token)
		}
	}
	c, err := r.Cookie("session")
	if err != nil {
		return 0, ""
	}
	return s.store.Authenticate(c.Value)
}
func secureCookie() bool { return os.Getenv("COOKIE_SECURE") == "true" }

type credentials struct{ Login, Password string }

func (s *Server) register(w http.ResponseWriter, r *http.Request) {
	var v credentials
	if !read(w, r, &v) {
		return
	}
	if err := s.store.Register(v.Login, v.Password); err != nil {
		failure(w, err)
		return
	}
	jsonOut(w, true)
}
func (s *Server) login(w http.ResponseWriter, r *http.Request) {
	var v credentials
	if !read(w, r, &v) {
		return
	}
	value, expiry, err := s.store.Login(v.Login, v.Password)
	if err == store.ErrInvalid {
		bad(w, 400, "Некорректные учётные данные")
		return
	}
	if err != nil {
		failure(w, err)
		return
	}
	http.SetCookie(w, &http.Cookie{Name: "session", Value: value, Path: "/", Expires: expiry, HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: secureCookie()})
	jsonOut(w, map[string]string{"token": value})
}

func (s *Server) logout(w http.ResponseWriter, r *http.Request, id int, key string) {
	if err := s.store.Logout(key); err != nil {
		failure(w, err)
		return
	}
	s.relay.logout(id, key)
	http.SetCookie(w, &http.Cookie{Name: "session", Path: "/", MaxAge: -1, HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: secureCookie()})
	jsonOut(w, true)
}

func (s *Server) me(w http.ResponseWriter, r *http.Request, id int, _ string) {
	v, err := s.store.Me(id)
	if err != nil {
		failure(w, err)
		return
	}
	jsonOut(w, v)
}

func (s *Server) users(w http.ResponseWriter, r *http.Request, id int, _ string) {
	v, err := s.store.FindUser(id, r.URL.Query().Get("login"))
	if err != nil {
		failure(w, err)
		return
	}
	jsonOut(w, v)
}

func (s *Server) contacts(w http.ResponseWriter, r *http.Request, id int, _ string) {
	v, err := s.store.Contacts(id)
	if err != nil {
		failure(w, err)
		return
	}
	jsonOut(w, v)
}

func (s *Server) contactAction(w http.ResponseWriter, r *http.Request, id int, _ string) {
	var v struct {
		ID     int
		Action string
	}
	if !read(w, r, &v) {
		return
	}
	other, err := s.store.ContactAction(id, v.ID, v.Action)
	if err != nil {
		failure(w, err)
		return
	}
	s.relay.notify(id, other)
	jsonOut(w, true)
}

func (s *Server) chats(w http.ResponseWriter, r *http.Request, id int, _ string) {
	v, err := s.store.Chats(id)
	if err != nil {
		failure(w, err)
		return
	}
	jsonOut(w, v)
}

func (s *Server) createChat(w http.ResponseWriter, r *http.Request, id int, _ string) {
	var v struct {
		ID                       int
		Algorithm, Mode, Padding string
	}
	if !read(w, r, &v) {
		return
	}
	chatID, err := s.store.CreateChat(id, v.ID, v.Algorithm, v.Mode, v.Padding)
	if err != nil {
		failure(w, err)
		return
	}
	s.relay.notify(id, v.ID)
	jsonOut(w, map[string]string{"id": chatID})
}

func (s *Server) closeChat(w http.ResponseWriter, r *http.Request, id int, _ string) {
	var v struct{ ID string }
	if !read(w, r, &v) {
		return
	}
	c, err := s.store.Close(id, v.ID)
	if err != nil {
		failure(w, err)
		return
	}
	s.relay.close(c)
	jsonOut(w, true)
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
func failure(w http.ResponseWriter, err error) {
	switch err {
	case store.ErrInvalid:
		bad(w, 400, "Некорректный запрос")
	case store.ErrUnauthorized:
		bad(w, 401, "Неверный логин или пароль")
	case store.ErrForbidden:
		bad(w, 403, "Действие запрещено")
	case store.ErrNotFound:
		bad(w, 404, "Не найдено")
	case store.ErrConflict:
		bad(w, 409, "Действие недоступно")
	default:
		bad(w, 500, "Внутренняя ошибка")
	}
}
