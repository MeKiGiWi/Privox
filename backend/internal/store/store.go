package store

import (
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"strings"
	"time"

	"golang.org/x/crypto/bcrypt"
	_ "modernc.org/sqlite"
)

const Schema = `
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    login TEXT UNIQUE NOT NULL,
    hash BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user INTEGER NOT NULL,
    expires INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS contacts (
    sender INTEGER,
    recipient INTEGER,
    accepted INTEGER DEFAULT 0,
    PRIMARY KEY (sender, recipient)
);

CREATE UNIQUE INDEX IF NOT EXISTS contact_pair
    ON contacts (min(sender, recipient), max(sender, recipient));

CREATE TABLE IF NOT EXISTS delivery_cancel (
    chat TEXT,
    epoch TEXT,
    id TEXT,
    expires INTEGER,
    PRIMARY KEY (chat, epoch, id)
);

CREATE TABLE IF NOT EXISTS chats (
    id TEXT PRIMARY KEY,
    a INTEGER,
    b INTEGER,
    algorithm TEXT,
    mode TEXT,
    padding TEXT,
    closed INTEGER DEFAULT 0
);
`

var (
	ErrInvalid      = errors.New("invalid_input")
	ErrUnauthorized = errors.New("unauthenticated")
	ErrForbidden    = errors.New("forbidden")
	ErrNotFound     = errors.New("not_found")
	ErrConflict     = errors.New("conflict")
)

type Store struct{ db *sql.DB }

func New(db *sql.DB) *Store { return &Store{db: db} }
func affected(result sql.Result, err error) bool {
	if err != nil {
		return false
	}
	n, err := result.RowsAffected()
	return err == nil && n > 0
}

func Token() string {
	var b [24]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}
func Digest(s string) string { b := sha256.Sum256([]byte(s)); return hex.EncodeToString(b[:]) }
func (c *Store) Authenticate(token string) (int, string) {
	if token == "" {
		return 0, ""
	}
	key := Digest(token)
	var id int
	_ = c.db.QueryRow(`
		SELECT user
		FROM sessions
		WHERE token = ? AND expires > ?
	`, key, time.Now().Unix()).Scan(&id)
	return id, key
}
func (c *Store) Register(login, password string) error {
	login = strings.ToLower(strings.TrimSpace(login))
	if !validCredentials(login, password) {
		return ErrInvalid
	}
	h, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return err
	}
	if _, err = c.db.Exec(`
		INSERT INTO users (login, hash)
		VALUES (?, ?)
	`, login, h); err != nil {
		return ErrConflict
	}
	return nil
}
func (c *Store) Login(login, password string) (string, time.Time, error) {
	login = strings.ToLower(strings.TrimSpace(login))
	if !validCredentials(login, password) {
		return "", time.Time{}, ErrInvalid
	}
	var id int
	var h []byte
	if c.db.QueryRow(`
		SELECT id, hash
		FROM users
		WHERE login = ?
	`, login).Scan(&id, &h) != nil || bcrypt.CompareHashAndPassword(h, []byte(password)) != nil {
		return "", time.Time{}, ErrUnauthorized
	}
	value := Token()
	expiry := time.Now().Add(24 * time.Hour)
	if _, err := c.db.Exec(`
		INSERT INTO sessions
		VALUES (?, ?, ?)
	`, Digest(value), id, expiry.Unix()); err != nil {
		return "", time.Time{}, err
	}
	return value, expiry, nil
}
func (c *Store) Logout(key string) error {
	_, err := c.db.Exec(`
		DELETE FROM sessions
		WHERE token = ?
	`, key)
	return err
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

func validCredentials(login, password string) bool {
	return LoginValid(login) && len(password) >= 8 && len(password) <= 72
}

type User struct {
	ID    int    `json:"id"`
	Login string `json:"login"`
}

func (c *Store) Me(id int) (User, error) {
	var u User
	u.ID = id
	err := c.db.QueryRow(`
		SELECT login
		FROM users
		WHERE id = ?
	`, id).Scan(&u.Login)
	return u, err
}
func (c *Store) FindUser(id int, login string) (User, error) {
	u := User{Login: strings.ToLower(strings.TrimSpace(login))}
	if c.db.QueryRow(`
		SELECT id
		FROM users
		WHERE login = ? AND id <> ?
	`, u.Login, id).Scan(&u.ID) != nil {
		return u, ErrNotFound
	}
	return u, nil
}

type Contact struct {
	ID     int    `json:"id"`
	Login  string `json:"login"`
	Status string `json:"status"`
}

func (c *Store) Contacts(id int) ([]Contact, error) {
	rows, err := c.db.Query(`
		SELECT
		    u.id,
		    u.login,
		    CASE
		        WHEN accepted = 1 THEN 'contact'
		        WHEN sender = ? THEN 'outgoing'
		        ELSE 'incoming'
		    END
		FROM contacts
		JOIN users u ON u.id = CASE
		    WHEN sender = ? THEN recipient
		    ELSE sender
		END
		WHERE ? IN (sender, recipient)
		ORDER BY u.login
	`, id, id, id)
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
func (c *Store) ContactAction(id, other int, action string) (int, error) {
	if other <= 0 || other == id {
		return 0, ErrInvalid
	}
	var ok bool
	switch action {
	case "request":
		ok = affected(c.db.Exec(`
			INSERT INTO contacts (sender, recipient)
			SELECT ?, id
			FROM users
			WHERE id = ?
		`, id, other))
	case "accept":
		ok = affected(c.db.Exec(`
			UPDATE contacts
			SET accepted = 1
			WHERE sender = ? AND recipient = ? AND accepted = 0
		`, other, id))
	case "reject":
		ok = affected(c.db.Exec(`
			DELETE FROM contacts
			WHERE sender = ? AND recipient = ? AND accepted = 0
		`, other, id))
	case "remove":
		ok = affected(c.db.Exec(`
			DELETE FROM contacts
			WHERE min(sender, recipient) = min(?, ?)
			    AND max(sender, recipient) = max(?, ?)
			    AND accepted = 1
		`, id, other, id, other))
	case "withdraw":
		ok = affected(c.db.Exec(`
			DELETE FROM contacts
			WHERE sender = ? AND recipient = ? AND accepted = 0
		`, id, other))
	default:
		return 0, ErrInvalid
	}
	if !ok {
		return 0, ErrConflict
	}
	return other, nil
}

type Chat struct {
	ID        string `json:"id"`
	A         int    `json:"a"`
	B         int    `json:"b"`
	Peer      string `json:"peer"`
	Algorithm string `json:"algorithm"`
	Mode      string `json:"mode"`
	Padding   string `json:"padding"`
}

func (c Chat) Other(id int) int {
	if id == c.A {
		return c.B
	}
	return c.A
}

func (c *Store) Chats(id int) ([]Chat, error) {
	rows, err := c.db.Query(`
		SELECT
		    id, a, b, algorithm, mode, padding,
		    (
		        SELECT login
		        FROM users
		        WHERE id = CASE WHEN a = ?1 THEN b ELSE a END
		    )
		FROM chats
		WHERE closed = 0 AND ? IN (a, b)
		ORDER BY rowid DESC
	`, id, id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []Chat{}
	for rows.Next() {
		var v Chat
		if err = rows.Scan(&v.ID, &v.A, &v.B, &v.Algorithm, &v.Mode, &v.Padding, &v.Peer); err != nil {
			return nil, err
		}
		list = append(list, v)
	}
	return list, rows.Err()
}
func (c *Store) Lookup(id int, chatID string) (Chat, error) {
	var v Chat
	err := c.db.QueryRow(`
		SELECT
		    id, a, b, algorithm, mode, padding,
		    (
		        SELECT login
		        FROM users
		        WHERE id = CASE WHEN a = ?1 THEN b ELSE a END
		    )
		FROM chats
		WHERE id = ?
		    AND closed = 0
		    AND ? IN (a, b)
	`, id, chatID, id).Scan(&v.ID, &v.A, &v.B, &v.Algorithm, &v.Mode, &v.Padding, &v.Peer)
	return v, err
}
func among(v, list string) bool {
	return v != "" && !strings.Contains(v, " ") && strings.Contains(" "+list+" ", " "+v+" ")
}
func (c *Store) CreateChat(id, other int, algorithm, mode, padding string) (string, error) {
	if other <= 0 || other == id {
		return "", ErrInvalid
	}
	if !among(algorithm, "Camellia MacGuffin") || !among(mode, "ECB CBC PCBC CFB OFB CTR RandomDelta") || !among(padding, "Zeros ANSI-X923 PKCS7 ISO10126") {
		return "", ErrInvalid
	}
	chatID := Token()
	if !affected(c.db.Exec(`
		INSERT INTO chats (id, a, b, algorithm, mode, padding)
		SELECT ?, ?, ?, ?, ?, ?
		WHERE EXISTS (
		    SELECT 1
		    FROM contacts
		    WHERE min(sender, recipient) = min(?, ?)
		        AND max(sender, recipient) = max(?, ?)
		        AND accepted = 1
		)
	`, chatID, id, other, algorithm, mode, padding, id, other, id, other)) {
		return "", ErrForbidden
	}
	return chatID, nil
}
func (c *Store) Close(id int, chatID string) (Chat, error) {
	v, err := c.Lookup(id, chatID)
	if err != nil || !affected(c.db.Exec(`
		UPDATE chats
		SET closed = 1
		WHERE id = ?
	`, chatID)) {
		return v, ErrNotFound
	}
	return v, nil
}

func (c *Store) CancelDelivery(chat, epoch, id string, expires int64) error {
	_, _ = c.db.Exec(`
		DELETE FROM delivery_cancel
		WHERE expires < ?
	`, time.Now().Unix())
	_, err := c.db.Exec(`
		INSERT OR IGNORE INTO delivery_cancel
		VALUES (?, ?, ?, ?)
	`, chat, epoch, id, expires)
	return err
}
func (c *Store) DeliveryCanceled(chat, epoch, id string) bool {
	var marked int
	return c.db.QueryRow(`
		SELECT 1
		FROM delivery_cancel
		WHERE chat = ? AND epoch = ? AND id = ?
	`, chat, epoch, id).Scan(&marked) == nil
}
