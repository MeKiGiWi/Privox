package catalog

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"strings"
	"time"

	"golang.org/x/crypto/bcrypt"
)

const Schema = `
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, login TEXT UNIQUE NOT NULL, hash BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS contacts(sender INTEGER, recipient INTEGER, accepted INTEGER DEFAULT 0, PRIMARY KEY(sender,recipient));
CREATE UNIQUE INDEX IF NOT EXISTS contact_pair ON contacts(min(sender,recipient),max(sender,recipient));
CREATE TABLE IF NOT EXISTS offline_keys(user INTEGER PRIMARY KEY, public TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS offline_cancel(chat TEXT, epoch TEXT, id TEXT, expires INTEGER, PRIMARY KEY(chat,epoch,id));
CREATE TABLE IF NOT EXISTS chats(id TEXT PRIMARY KEY,a INTEGER,b INTEGER,algorithm TEXT,mode TEXT,padding TEXT,closed INTEGER DEFAULT 0);
`

var (
	ErrInvalid      = errors.New("invalid_input")
	ErrUnauthorized = errors.New("unauthenticated")
	ErrForbidden    = errors.New("forbidden")
	ErrNotFound     = errors.New("not_found")
	ErrConflict     = errors.New("conflict")
)

type User struct {
	ID    int    `json:"id"`
	Login string `json:"login"`
}
type Contact struct {
	ID     int    `json:"id"`
	Login  string `json:"login"`
	Status string `json:"status"`
}
type Chat struct {
	ID            string `json:"id"`
	A             int    `json:"a"`
	B             int    `json:"b"`
	Peer          string `json:"peer"`
	Algorithm     string `json:"algorithm"`
	Mode          string `json:"mode"`
	Padding       string `json:"padding"`
	OfflinePublic string `json:"offlinePublic,omitempty"`
}

func (c Chat) Other(id int) int {
	if id == c.A {
		return c.B
	}
	return c.A
}

type SQLiteRepository struct{ db *sql.DB }

func NewSQLiteRepository(db *sql.DB) *SQLiteRepository { return &SQLiteRepository{db: db} }
func Token() string {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}
func Digest(s string) string { b := sha256.Sum256([]byte(s)); return hex.EncodeToString(b[:]) }
func (c *SQLiteRepository) Authenticate(token string) (int, string) {
	if token == "" {
		return 0, ""
	}
	key := Digest(token)
	var id int
	_ = c.db.QueryRow("SELECT user FROM sessions WHERE token=? AND expires>?", key, time.Now().Unix()).Scan(&id)
	return id, key
}
func (c *SQLiteRepository) Register(login, password string) error {
	login = strings.ToLower(strings.TrimSpace(login))
	if !LoginValid(login) || len(password) < 8 || len(password) > 72 {
		return ErrInvalid
	}
	h, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return err
	}
	if _, err = c.db.Exec("INSERT INTO users(login,hash) VALUES(?,?)", login, h); err != nil {
		return ErrConflict
	}
	return nil
}
func (c *SQLiteRepository) Login(login, password string) (string, time.Time, error) {
	login = strings.ToLower(strings.TrimSpace(login))
	var id int
	var h []byte
	if c.db.QueryRow("SELECT id,hash FROM users WHERE login=?", login).Scan(&id, &h) != nil || bcrypt.CompareHashAndPassword(h, []byte(password)) != nil {
		return "", time.Time{}, ErrUnauthorized
	}
	value := Token()
	expiry := time.Now().Add(24 * time.Hour)
	if _, err := c.db.Exec("INSERT INTO sessions VALUES(?,?,?)", Digest(value), id, expiry.Unix()); err != nil {
		return "", time.Time{}, err
	}
	return value, expiry, nil
}
func (c *SQLiteRepository) Logout(key string) error {
	_, err := c.db.Exec("DELETE FROM sessions WHERE token=?", key)
	return err
}
func (c *SQLiteRepository) Me(id int) (User, error) {
	var u User
	u.ID = id
	err := c.db.QueryRow("SELECT login FROM users WHERE id=?", id).Scan(&u.Login)
	return u, err
}
func (c *SQLiteRepository) FindUser(id int, login string) (User, error) {
	u := User{Login: strings.ToLower(strings.TrimSpace(login))}
	if c.db.QueryRow("SELECT id FROM users WHERE login=? AND id<>?", u.Login, id).Scan(&u.ID) != nil {
		return u, ErrNotFound
	}
	return u, nil
}
func (c *SQLiteRepository) Contacts(id int) ([]Contact, error) {
	rows, err := c.db.Query(`SELECT u.id,u.login,CASE WHEN accepted=1 THEN 'contact' WHEN sender=? THEN 'outgoing' ELSE 'incoming' END FROM contacts JOIN users u ON u.id=CASE WHEN sender=? THEN recipient ELSE sender END WHERE ? IN(sender,recipient) ORDER BY u.login`, id, id, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []Contact{}
	for rows.Next() {
		var v Contact
		if err = rows.Scan(&v.ID, &v.Login, &v.Status); err != nil {
			return nil, err
		}
		list = append(list, v)
	}
	return list, rows.Err()
}
func affected(result sql.Result, err error) bool {
	if err != nil {
		return false
	}
	n, err := result.RowsAffected()
	return err == nil && n > 0
}
func (c *SQLiteRepository) ContactAction(id, other int, action string) (int, error) {
	if other <= 0 || other == id {
		return 0, ErrInvalid
	}
	var ok bool
	switch action {
	case "request":
		ok = affected(c.db.Exec("INSERT INTO contacts(sender,recipient) SELECT ?,id FROM users WHERE id=?", id, other))
	case "accept":
		ok = affected(c.db.Exec("UPDATE contacts SET accepted=1 WHERE sender=? AND recipient=? AND accepted=0", other, id))
	case "reject":
		ok = affected(c.db.Exec("DELETE FROM contacts WHERE sender=? AND recipient=? AND accepted=0", other, id))
	case "remove":
		ok = affected(c.db.Exec("DELETE FROM contacts WHERE min(sender,recipient)=min(?,?) AND max(sender,recipient)=max(?,?) AND accepted=1", id, other, id, other))
	case "withdraw":
		ok = affected(c.db.Exec("DELETE FROM contacts WHERE sender=? AND recipient=? AND accepted=0", id, other))
	}
	if !ok {
		return 0, ErrConflict
	}
	return other, nil
}
func (c *SQLiteRepository) Chats(id int) ([]Chat, error) {
	rows, err := c.db.Query(`SELECT id,a,b,algorithm,mode,padding,(SELECT login FROM users WHERE id=CASE WHEN a=?1 THEN b ELSE a END),coalesce((SELECT public FROM offline_keys WHERE user=CASE WHEN a=?1 THEN b ELSE a END),'') FROM chats WHERE closed=0 AND ? IN(a,b) ORDER BY rowid DESC`, id, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []Chat{}
	for rows.Next() {
		var v Chat
		if err = rows.Scan(&v.ID, &v.A, &v.B, &v.Algorithm, &v.Mode, &v.Padding, &v.Peer, &v.OfflinePublic); err != nil {
			return nil, err
		}
		list = append(list, v)
	}
	return list, rows.Err()
}
func (c *SQLiteRepository) Lookup(id int, chatID string) (Chat, error) {
	var v Chat
	err := c.db.QueryRow(`SELECT id,a,b,algorithm,mode,padding,(SELECT login FROM users WHERE id=CASE WHEN a=?1 THEN b ELSE a END),coalesce((SELECT public FROM offline_keys WHERE user=CASE WHEN a=?1 THEN b ELSE a END),'') FROM chats WHERE id=? AND closed=0 AND ? IN (a,b)`, id, chatID, id).Scan(&v.ID, &v.A, &v.B, &v.Algorithm, &v.Mode, &v.Padding, &v.Peer, &v.OfflinePublic)
	return v, err
}
func (c *SQLiteRepository) Direct(id, other int) (string, bool, error) {
	if other <= 0 || other == id {
		return "", false, ErrInvalid
	}
	var chatID string
	err := c.db.QueryRow(`SELECT id FROM chats WHERE closed=0 AND ((a=?1 AND b=?2) OR (a=?2 AND b=?1)) ORDER BY rowid DESC LIMIT 1`, id, other).Scan(&chatID)
	if errors.Is(err, sql.ErrNoRows) {
		chatID = Token()
		result, e := c.db.Exec(`INSERT INTO chats(id,a,b,algorithm,mode,padding) SELECT ?,?,id,'Camellia','CTR','PKCS7' FROM users WHERE id=?`, chatID, id, other)
		if e != nil {
			return "", false, e
		}
		if !affected(result, nil) {
			return "", false, ErrNotFound
		}
		return chatID, true, nil
	}
	return chatID, false, err
}
func among(v, list string) bool {
	return v != "" && !strings.Contains(v, " ") && strings.Contains(" "+list+" ", " "+v+" ")
}
func (c *SQLiteRepository) CreateChat(id, other int, algorithm, mode, padding string) (string, error) {
	if !among(algorithm, "Camellia MacGuffin") || !among(mode, "ECB CBC PCBC CFB OFB CTR RandomDelta") || !among(padding, "Zeros ANSI-X923 PKCS7 ISO10126") {
		return "", ErrInvalid
	}
	chatID := Token()
	if !affected(c.db.Exec(`INSERT INTO chats(id,a,b,algorithm,mode,padding) SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM contacts WHERE min(sender,recipient)=min(?,?) AND max(sender,recipient)=max(?,?) AND accepted=1)`, chatID, id, other, algorithm, mode, padding, id, other, id, other)) {
		return "", ErrForbidden
	}
	return chatID, nil
}
func (c *SQLiteRepository) Close(id int, chatID string) (Chat, error) {
	v, err := c.Lookup(id, chatID)
	if err != nil || !affected(c.db.Exec("UPDATE chats SET closed=1 WHERE id=?", chatID)) {
		return v, ErrNotFound
	}
	return v, nil
}
func (c *SQLiteRepository) RegisterOffline(id int, public string) ([]int, error) {
	result, err := c.db.Exec("INSERT INTO offline_keys VALUES(?,?) ON CONFLICT(user) DO NOTHING", id, public)
	if err != nil {
		return nil, err
	}
	if !affected(result, nil) {
		var stored string
		if c.db.QueryRow("SELECT public FROM offline_keys WHERE user=?", id).Scan(&stored) != nil || stored != public {
			return nil, ErrConflict
		}
		return nil, nil
	}
	rows, err := c.db.Query("SELECT DISTINCT CASE WHEN a=?1 THEN b ELSE a END FROM chats WHERE ?1 IN(a,b) AND closed=0", id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := []int{}
	for rows.Next() {
		var other int
		if rows.Scan(&other) == nil {
			ids = append(ids, other)
		}
	}
	return ids, rows.Err()
}
func (c *SQLiteRepository) OfflinePublic(id int) (string, error) {
	var key string
	err := c.db.QueryRow("SELECT public FROM offline_keys WHERE user=?", id).Scan(&key)
	return key, err
}
func (c *SQLiteRepository) CancelOffline(chat, epoch, id string, expires int64) error {
	_, _ = c.db.Exec("DELETE FROM offline_cancel WHERE expires<?", time.Now().Unix())
	_, err := c.db.Exec("INSERT OR IGNORE INTO offline_cancel VALUES(?,?,?,?)", chat, epoch, id, expires)
	return err
}
func (c *SQLiteRepository) OfflineCanceled(chat, epoch, id string) bool {
	var marked int
	return c.db.QueryRow("SELECT 1 FROM offline_cancel WHERE chat=? AND epoch=? AND id=?", chat, epoch, id).Scan(&marked) == nil
}
func LoginValid(v string) bool {
	if len(v) < 3 || len(v) > 32 {
		return false
	}
	for _, r := range v {
		if !(r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_') {
			return false
		}
	}
	return true
}
