package catalog

import (
	"database/sql"
	"strings"
	"time"
)

type Repository interface {
	Authenticate(token string) (int, string)
	Register(login, password string) error
	Login(login, password string) (string, time.Time, error)
	Logout(key string) error
	Me(id int) (User, error)
	FindUser(id int, login string) (User, error)
	Contacts(id int) ([]Contact, error)
	ContactAction(id, other int, action string) (int, error)
	Chats(id int) ([]Chat, error)
	Lookup(id int, chatID string) (Chat, error)
	Direct(id, other int) (string, bool, error)
	CreateChat(id, other int, algorithm, mode, padding string) (string, error)
	Close(id int, chatID string) (Chat, error)
	RegisterOffline(id int, public string) ([]int, error)
	OfflinePublic(id int) (string, error)
	CancelOffline(chat, epoch, id string, expires int64) error
	OfflineCanceled(chat, epoch, id string) bool
}

type Catalog struct{ repository Repository }

func New(db *sql.DB) *Catalog                              { return NewWithRepository(NewSQLiteRepository(db)) }
func NewWithRepository(repository Repository) *Catalog     { return &Catalog{repository: repository} }
func (c *Catalog) Authenticate(token string) (int, string) { return c.repository.Authenticate(token) }
func (c *Catalog) Register(login, password string) error {
	if !LoginValid(strings.ToLower(strings.TrimSpace(login))) || len(password) < 8 || len(password) > 72 {
		return ErrInvalid
	}
	return c.repository.Register(login, password)
}
func (c *Catalog) Login(login, password string) (string, time.Time, error) {
	if !LoginValid(strings.ToLower(strings.TrimSpace(login))) || len(password) < 8 || len(password) > 72 {
		return "", time.Time{}, ErrInvalid
	}
	return c.repository.Login(login, password)
}
func (c *Catalog) Logout(key string) error { return c.repository.Logout(key) }
func (c *Catalog) Me(id int) (User, error) { return c.repository.Me(id) }
func (c *Catalog) FindUser(id int, login string) (User, error) {
	return c.repository.FindUser(id, login)
}
func (c *Catalog) Contacts(id int) ([]Contact, error) { return c.repository.Contacts(id) }
func (c *Catalog) ContactAction(id, other int, action string) (int, error) {
	if other <= 0 || other == id {
		return 0, ErrInvalid
	}
	if action != "request" && action != "accept" && action != "reject" && action != "remove" && action != "withdraw" {
		return 0, ErrInvalid
	}
	return c.repository.ContactAction(id, other, action)
}
func (c *Catalog) Chats(id int) ([]Chat, error)               { return c.repository.Chats(id) }
func (c *Catalog) Lookup(id int, chatID string) (Chat, error) { return c.repository.Lookup(id, chatID) }
func (c *Catalog) Direct(id, other int) (string, bool, error) {
	if other <= 0 || other == id {
		return "", false, ErrInvalid
	}
	return c.repository.Direct(id, other)
}
func (c *Catalog) CreateChat(id, other int, algorithm, mode, padding string) (string, error) {
	if other <= 0 || other == id {
		return "", ErrInvalid
	}
	if !among(algorithm, "Camellia MacGuffin") || !among(mode, "ECB CBC PCBC CFB OFB CTR RandomDelta") || !among(padding, "Zeros ANSI-X923 PKCS7 ISO10126") {
		return "", ErrInvalid
	}
	return c.repository.CreateChat(id, other, algorithm, mode, padding)
}
func (c *Catalog) Close(id int, chatID string) (Chat, error) { return c.repository.Close(id, chatID) }
func (c *Catalog) RegisterOffline(id int, public string) ([]int, error) {
	return c.repository.RegisterOffline(id, public)
}
func (c *Catalog) OfflinePublic(id int) (string, error) { return c.repository.OfflinePublic(id) }
func (c *Catalog) CancelOffline(chat, epoch, id string, expires int64) error {
	return c.repository.CancelOffline(chat, epoch, id, expires)
}
func (c *Catalog) OfflineCanceled(chat, epoch, id string) bool {
	return c.repository.OfflineCanceled(chat, epoch, id)
}
