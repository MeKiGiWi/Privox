package main

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	amqp "github.com/rabbitmq/amqp091-go"
	"golang.org/x/crypto/bcrypt"
	_ "modernc.org/sqlite"
)

const schema = `
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, login TEXT UNIQUE NOT NULL, hash BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS contacts(sender INTEGER, recipient INTEGER, accepted INTEGER DEFAULT 0, PRIMARY KEY(sender,recipient));
CREATE UNIQUE INDEX IF NOT EXISTS contact_pair ON contacts(min(sender,recipient),max(sender,recipient));
CREATE TABLE IF NOT EXISTS offline_keys(user INTEGER PRIMARY KEY, public TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS offline_cancel(chat TEXT, epoch TEXT, id TEXT, expires INTEGER, PRIMARY KEY(chat,epoch,id));
CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY,a INTEGER,b INTEGER,algorithm TEXT,mode TEXT,padding TEXT,closed INTEGER DEFAULT 0);
`

type server struct {
	db     *sql.DB
	broker *amqp.Connection
	mu     sync.Mutex
	peers  map[int]*peer
	rooms  map[string]*room
}

type chat struct {
	ID            string `json:"id"`
	A             int    `json:"a"`
	B             int    `json:"b"`
	Peer          string `json:"peer"`
	Algorithm     string `json:"algorithm"`
	Mode          string `json:"mode"`
	Padding       string `json:"padding"`
	OfflinePublic string `json:"offlinePublic,omitempty"`
}

func (c chat) other(id int) int {
	if id == c.A {
		return c.B
	}
	return c.A
}

type room struct {
	chat
	epoch    string
	joined   map[int]bool
	public   map[int]string
	ready    map[int]bool
	canceled map[string]bool
}

type peer struct {
	id       int
	token    string
	ws       *websocket.Conn
	queue    string
	pending  map[string]delivery
	returned <-chan amqp.Return
	offline  *amqp.Channel
}
type delivery struct {
	m event
	d amqp.Delivery
}

type event struct {
	Type    string `json:"type"`
	Chat    string `json:"chat,omitempty"`
	Epoch   string `json:"epoch,omitempty"`
	ID      string `json:"id,omitempty"`
	Public  string `json:"public,omitempty"`
	Index   int    `json:"index"`
	Count   int    `json:"count,omitempty"`
	Data    string `json:"data,omitempty"`
	From    int    `json:"from,omitempty"`
	Ack     string `json:"ack,omitempty"`
	Offline bool   `json:"offline,omitempty"`
}

func token() string {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}
func digest(s string) string { b := sha256.Sum256([]byte(s)); return hex.EncodeToString(b[:]) }
func jsonOut(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}
func bad(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	jsonOut(w, map[string]string{"error": msg})
}
func read(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, 8192)
	if err := json.NewDecoder(r.Body).Decode(v); err != nil {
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
	var id int
	key := digest(c.Value)
	_ = s.db.QueryRow("SELECT user FROM sessions WHERE token=? AND expires>?", key, time.Now().Unix()).Scan(&id)
	return id, key
}
func loginValid(v string) bool {
	if len(v) < 3 || len(v) > 32 {
		return false
	}
	for _, c := range v {
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_') {
			return false
		}
	}
	return true
}
func (s *server) login(w http.ResponseWriter, r *http.Request, register bool) {
	var v struct{ Login, Password string }
	if !read(w, r, &v) {
		return
	}
	v.Login = strings.ToLower(strings.TrimSpace(v.Login))
	if !loginValid(v.Login) || len(v.Password) < 8 || len(v.Password) > 72 {
		bad(w, 400, "Логин: 3–32 латинских символа, цифры или _. Пароль: 8–72 байта")
		return
	}
	if register {
		h, err := bcrypt.GenerateFromPassword([]byte(v.Password), bcrypt.DefaultCost)
		if err != nil {
			bad(w, 500, "Ошибка регистрации")
			return
		}
		if _, err = s.db.Exec("INSERT INTO users(login,hash) VALUES(?,?)", v.Login, h); err != nil {
			bad(w, 409, "Логин занят")
			return
		}
		jsonOut(w, true)
		return
	}
	var id int
	var h []byte
	if s.db.QueryRow("SELECT id,hash FROM users WHERE login=?", v.Login).Scan(&id, &h) != nil || bcrypt.CompareHashAndPassword(h, []byte(v.Password)) != nil {
		bad(w, 401, "Неверный логин или пароль")
		return
	}
	value := token()
	expiry := time.Now().Add(24 * time.Hour)
	if _, err := s.db.Exec("INSERT INTO sessions VALUES(?,?,?)", digest(value), id, expiry.Unix()); err != nil {
		bad(w, 500, "Ошибка создания сессии")
		return
	}
	http.SetCookie(w, &http.Cookie{Name: "session", Value: value, Path: "/", Expires: expiry, HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: os.Getenv("COOKIE_SECURE") == "true"})
	jsonOut(w, true)
}

func (s *server) lookup(id int, chatID string) (c chat, err error) {
	err = s.db.QueryRow(`SELECT id,a,b,algorithm,mode,padding,(SELECT login FROM users WHERE id=CASE WHEN a=?1 THEN b ELSE a END),coalesce((SELECT public FROM offline_keys WHERE user=CASE WHEN a=?1 THEN b ELSE a END),'') FROM chats WHERE id=? AND closed=0 AND ? IN (a,b)`, id, chatID, id).Scan(&c.ID, &c.A, &c.B, &c.Algorithm, &c.Mode, &c.Padding, &c.Peer, &c.OfflinePublic)
	return
}
func affected(result sql.Result, err error) bool {
	if err != nil {
		return false
	}
	n, err := result.RowsAffected()
	return err == nil && n > 0
}
func (s *server) api(w http.ResponseWriter, r *http.Request) {
	if !sameOrigin(r) {
		bad(w, 403, "Недопустимый origin")
		return
	}
	route := r.Method + " " + r.URL.Path
	switch route {
	case "GET /health":
		if s.broker == nil || s.broker.IsClosed() {
			bad(w, http.StatusServiceUnavailable, "RabbitMQ unavailable")
			return
		}
		jsonOut(w, true)
		return
	case "POST /api/register":
		s.login(w, r, true)
		return
	case "POST /api/login":
		s.login(w, r, false)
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
		if _, err := s.db.Exec("DELETE FROM sessions WHERE token=?", key); err != nil {
			bad(w, 500, "Ошибка завершения сессии")
			return
		}
		s.mu.Lock()
		if p := s.peers[id]; p != nil && p.token == key {
			s.detach(p)
			p.ws.Close()
		}
		s.mu.Unlock()
		http.SetCookie(w, &http.Cookie{Name: "session", Path: "/", MaxAge: -1, HttpOnly: true, SameSite: http.SameSiteStrictMode, Secure: os.Getenv("COOKIE_SECURE") == "true"})
		jsonOut(w, true)
	case "GET /api/me":
		var name string
		if s.db.QueryRow("SELECT login FROM users WHERE id=?", id).Scan(&name) != nil {
			bad(w, 500, "Ошибка чтения аккаунта")
			return
		}
		jsonOut(w, map[string]any{"id": id, "login": name})
	case "GET /api/users":
		var other int
		name := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("login")))
		if s.db.QueryRow("SELECT id FROM users WHERE login=? AND id<>?", name, id).Scan(&other) != nil {
			bad(w, 404, "Пользователь не найден")
			return
		}
		jsonOut(w, map[string]any{"id": other, "login": name})
	case "GET /api/contacts":
		rows, err := s.db.Query(`SELECT u.id,u.login,CASE WHEN accepted=1 THEN 'contact' WHEN sender=? THEN 'outgoing' ELSE 'incoming' END
  FROM contacts JOIN users u ON u.id=CASE WHEN sender=? THEN recipient ELSE sender END WHERE ? IN(sender,recipient) ORDER BY u.login`, id, id, id)
		if err != nil {
			bad(w, 500, "Ошибка чтения контактов")
			return
		}
		defer rows.Close()
		list := []map[string]any{}
		for rows.Next() {
			var other int
			var login, status string
			if err = rows.Scan(&other, &login, &status); err != nil {
				break
			}
			list = append(list, map[string]any{"id": other, "login": login, "status": status})
		}
		if err != nil || rows.Err() != nil {
			bad(w, 500, "Ошибка чтения контактов")
			return
		}
		jsonOut(w, list)
	case "POST /api/contacts":
		var v struct {
			ID     int
			Action string
		}
		if !read(w, r, &v) {
			return
		}
		if v.ID <= 0 || v.ID == id {
			bad(w, 400, "Некорректный контакт")
			return
		}
		var ok bool
		switch v.Action {
		case "request":
			ok = affected(s.db.Exec("INSERT INTO contacts(sender,recipient) SELECT ?,id FROM users WHERE id=?", id, v.ID))
		case "accept":
			ok = affected(s.db.Exec("UPDATE contacts SET accepted=1 WHERE sender=? AND recipient=? AND accepted=0", v.ID, id))
		case "reject":
			ok = affected(s.db.Exec("DELETE FROM contacts WHERE sender=? AND recipient=? AND accepted=0", v.ID, id))
		case "remove":
			ok = affected(s.db.Exec("DELETE FROM contacts WHERE min(sender,recipient)=min(?,?) AND max(sender,recipient)=max(?,?) AND accepted=1", id, v.ID, id, v.ID))
		case "withdraw":
			ok = affected(s.db.Exec("DELETE FROM contacts WHERE sender=? AND recipient=? AND accepted=0", id, v.ID))
		}
		if !ok {
			bad(w, 409, "Действие недоступно")
			return
		}
		s.mu.Lock()
		s.notify(id, v.ID)
		s.mu.Unlock()
		jsonOut(w, true)
	case "POST /api/offline-key":
		s.registerOffline(w, r, id)
	case "GET /api/chats":
		rows, err := s.db.Query(`SELECT id,a,b,algorithm,mode,padding,(SELECT login FROM users WHERE id=CASE WHEN a=?1 THEN b ELSE a END),coalesce((SELECT public FROM offline_keys WHERE user=CASE WHEN a=?1 THEN b ELSE a END),'') FROM chats WHERE closed=0 AND ? IN(a,b) ORDER BY rowid DESC`, id, id)
		if err != nil {
			bad(w, 500, "Ошибка чтения чатов")
			return
		}
		defer rows.Close()
		list := []chat{}
		for rows.Next() {
			var c chat
			if err = rows.Scan(&c.ID, &c.A, &c.B, &c.Algorithm, &c.Mode, &c.Padding, &c.Peer, &c.OfflinePublic); err != nil {
				break
			}
			list = append(list, c)
		}
		if err != nil || rows.Err() != nil {
			bad(w, 500, "Ошибка чтения чатов")
			return
		}
		jsonOut(w, list)
	case "POST /api/direct":
		var v struct{ ID int }
		if !read(w, r, &v) {
			return
		}
		if v.ID <= 0 || v.ID == id {
			bad(w, 400, "Некорректный собеседник")
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		var chatID string
		err := s.db.QueryRow(`SELECT id FROM chats WHERE closed=0 AND ((a=?1 AND b=?2) OR (a=?2 AND b=?1)) ORDER BY rowid DESC LIMIT 1`, id, v.ID).Scan(&chatID)
		if errors.Is(err, sql.ErrNoRows) {
			chatID = token()
			result, insertErr := s.db.Exec(`INSERT INTO chats(id,a,b,algorithm,mode,padding)
				SELECT ?,?,id,'Camellia','CTR','PKCS7' FROM users WHERE id=?`, chatID, id, v.ID)
			if insertErr != nil {
				bad(w, 500, "Не удалось открыть переписку")
				return
			}
			if !affected(result, nil) {
				bad(w, 404, "Пользователь не найден")
				return
			}
			s.notify(id, v.ID)
		} else if err != nil {
			bad(w, 500, "Не удалось открыть переписку")
			return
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
		if !among(v.Algorithm, "Camellia MacGuffin") || !among(v.Mode, "ECB CBC PCBC CFB OFB CTR RandomDelta") || !among(v.Padding, "Zeros ANSI-X923 PKCS7 ISO10126") {
			bad(w, 400, "Некорректные параметры шифрования")
			return
		}
		chatID := token()
		if !affected(s.db.Exec(`INSERT INTO chats(id,a,b,algorithm,mode,padding) SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM contacts WHERE min(sender,recipient)=min(?,?) AND max(sender,recipient)=max(?,?) AND accepted=1)`, chatID, id, v.ID, v.Algorithm, v.Mode, v.Padding, id, v.ID, id, v.ID)) {
			bad(w, 403, "Чат доступен только для контактов")
			return
		}
		s.mu.Lock()
		s.notify(id, v.ID)
		s.mu.Unlock()
		jsonOut(w, map[string]string{"id": chatID})
	case "POST /api/close":
		var v struct{ ID string }
		if !read(w, r, &v) {
			return
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		c, err := s.lookup(id, v.ID)
		if err != nil || !affected(s.db.Exec("UPDATE chats SET closed=1 WHERE id=?", v.ID)) {
			bad(w, 404, "Чат недоступен")
			return
		}
		if rm := s.rooms[v.ID]; rm != nil {
			clear(rm.joined)
			s.reset(rm, c.A, c.B)
			delete(s.rooms, v.ID)
		}
		s.notify(c.A, c.B)
		jsonOut(w, true)
	default:
		bad(w, 404, "Не найдено")
	}
}
func among(v, list string) bool {
	return v != "" && !strings.Contains(v, " ") && strings.Contains(" "+list+" ", " "+v+" ")
}
func (s *server) notify(ids ...int) {
	for _, id := range ids {
		s.send(id, event{Type: "refresh"})
	}
}
func (s *server) send(id int, m event) bool {
	p := s.peers[id]
	if p == nil {
		return false
	}
	_ = p.ws.SetWriteDeadline(time.Now().Add(2 * time.Second))
	if err := p.ws.WriteJSON(m); err != nil {
		p.ws.Close()
		return false
	}
	return true
}
func (s *server) discard(rm *room, id string) {
	for _, user := range []int{rm.A, rm.B} {
		if p := s.peers[user]; p != nil {
			for ack, d := range p.pending {
				if d.m.Chat == rm.ID && d.m.Epoch == rm.epoch && (id == "" || d.m.ID == id) {
					_ = d.d.Ack(false)
					delete(p.pending, ack)
				}
			}
		}
	}
}
func (s *server) reset(rm *room, departed ...int) {
	s.discard(rm, "")
	rm.epoch = token()
	rm.public = map[int]string{}
	rm.ready = map[int]bool{}
	rm.canceled = map[string]bool{}
	for id := range rm.joined {
		kind := "waiting"
		if rm.joined[rm.other(id)] {
			kind = "exchange"
		}
		s.send(id, event{Type: kind, Chat: rm.ID, Epoch: rm.epoch})
	}
	for _, id := range departed {
		s.send(id, event{Type: "left", Chat: rm.ID, Epoch: rm.epoch})
	}
}
func (s *server) detach(p *peer) {
	if s.peers[p.id] != p {
		return
	}
	for id, rm := range s.rooms {
		if rm.joined[p.id] {
			delete(rm.joined, p.id)
			s.reset(rm)
		}
		if len(rm.joined) == 0 {
			delete(s.rooms, id)
		}
	}
	delete(s.peers, p.id)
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
	if _, err = db.Exec(schema); err != nil {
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
	s := &server{db: db, broker: broker, peers: map[int]*peer{}, rooms: map[string]*room{}}
	addr := os.Getenv("ADDR")
	if addr == "" {
		addr = ":8080"
	}
	svc := http.Server{Addr: addr, Handler: http.HandlerFunc(s.api), ReadHeaderTimeout: 5 * time.Second}
	log.Print("Listening on ", addr)
	if err = svc.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		log.Fatal(err)
	}
}
