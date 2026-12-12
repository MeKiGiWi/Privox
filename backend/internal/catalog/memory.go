package catalog

import (
	"sort"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/bcrypt"
)

type memoryUser struct {
	id    int
	login string
	hash  []byte
}
type memoryContact struct {
	sender, recipient int
	accepted          bool
}
type memoryCancel struct{ chat, epoch, id string }
type memorySession struct {
	user    int
	expires time.Time
}

type MemoryRepository struct {
	mu        sync.Mutex
	users     map[int]memoryUser
	sessions  map[string]memorySession
	contacts  map[[2]int]memoryContact
	chats     map[string]Chat
	offline   map[int]string
	cancelled map[memoryCancel]bool
	nextUser  int
}

func NewMemoryRepository() *MemoryRepository {
	return &MemoryRepository{users: map[int]memoryUser{}, sessions: map[string]memorySession{}, contacts: map[[2]int]memoryContact{}, chats: map[string]Chat{}, offline: map[int]string{}, cancelled: map[memoryCancel]bool{}, nextUser: 1}
}
func pair(a, b int) [2]int {
	if a > b {
		return [2]int{b, a}
	}
	return [2]int{a, b}
}
func (m *MemoryRepository) Authenticate(token string) (int, string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := Digest(token)
	session := m.sessions[key]
	if session.user == 0 || !session.expires.After(time.Now()) {
		delete(m.sessions, key)
		return 0, key
	}
	return session.user, key
}
func (m *MemoryRepository) Register(login, password string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	login = strings.ToLower(strings.TrimSpace(login))
	for _, u := range m.users {
		if u.login == login {
			return ErrConflict
		}
	}
	h, err := bcrypt.GenerateFromPassword([]byte(password), bcrypt.DefaultCost)
	if err != nil {
		return err
	}
	id := m.nextUser
	m.nextUser++
	m.users[id] = memoryUser{id: id, login: login, hash: h}
	return nil
}
func (m *MemoryRepository) Login(login, password string) (string, time.Time, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	login = strings.ToLower(strings.TrimSpace(login))
	for _, u := range m.users {
		if u.login == login && bcrypt.CompareHashAndPassword(u.hash, []byte(password)) == nil {
			token := Token()
			expires := time.Now().Add(24 * time.Hour)
			m.sessions[Digest(token)] = memorySession{user: u.id, expires: expires}
			return token, expires, nil
		}
	}
	return "", time.Time{}, ErrUnauthorized
}
func (m *MemoryRepository) Logout(key string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	delete(m.sessions, key)
	return nil
}
func (m *MemoryRepository) Me(id int) (User, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	u, ok := m.users[id]
	if !ok {
		return User{}, ErrNotFound
	}
	return User{ID: u.id, Login: u.login}, nil
}
func (m *MemoryRepository) FindUser(id int, login string) (User, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	login = strings.ToLower(strings.TrimSpace(login))
	for _, u := range m.users {
		if u.id != id && u.login == login {
			return User{ID: u.id, Login: u.login}, nil
		}
	}
	return User{}, ErrNotFound
}
func (m *MemoryRepository) Contacts(id int) ([]Contact, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	list := []Contact{}
	for _, c := range m.contacts {
		other := 0
		status := ""
		if c.recipient == id {
			other = c.sender
			if c.accepted {
				status = "contact"
			} else {
				status = "incoming"
			}
		} else if c.sender == id {
			other = c.recipient
			if c.accepted {
				status = "contact"
			} else {
				status = "outgoing"
			}
		}
		if other != 0 {
			list = append(list, Contact{ID: other, Login: m.users[other].login, Status: status})
		}
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Login < list[j].Login })
	return list, nil
}
func (m *MemoryRepository) ContactAction(id, other int, action string) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := pair(id, other)
	c, exists := m.contacts[key]
	switch action {
	case "request":
		if exists || m.users[other].id == 0 {
			return 0, ErrConflict
		}
		m.contacts[key] = memoryContact{sender: id, recipient: other}
	case "accept":
		if !exists || c.recipient != id || c.accepted {
			return 0, ErrConflict
		}
		c.accepted = true
		m.contacts[key] = c
	case "reject":
		if !exists || c.recipient != id || c.accepted {
			return 0, ErrConflict
		}
		delete(m.contacts, key)
	case "remove":
		if !exists || !c.accepted {
			return 0, ErrConflict
		}
		delete(m.contacts, key)
	case "withdraw":
		if !exists || c.sender != id || c.accepted {
			return 0, ErrConflict
		}
		delete(m.contacts, key)
	default:
		return 0, ErrInvalid
	}
	return other, nil
}
func (m *MemoryRepository) Chats(id int) ([]Chat, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	list := []Chat{}
	for _, c := range m.chats {
		if c.A == id || c.B == id {
			c.Peer = m.users[c.Other(id)].login
			c.OfflinePublic = m.offline[c.Other(id)]
			list = append(list, c)
		}
	}
	sort.Slice(list, func(i, j int) bool { return list[i].ID < list[j].ID })
	return list, nil
}
func (m *MemoryRepository) Lookup(id int, chatID string) (Chat, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.chats[chatID]
	if !ok || (c.A != id && c.B != id) {
		return Chat{}, ErrNotFound
	}
	c.Peer = m.users[c.Other(id)].login
	c.OfflinePublic = m.offline[c.Other(id)]
	return c, nil
}
func (m *MemoryRepository) Direct(id, other int) (string, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, c := range m.chats {
		if pair(c.A, c.B) == pair(id, other) {
			return c.ID, false, nil
		}
	}
	if m.users[other].id == 0 {
		return "", false, ErrNotFound
	}
	idChat := Token()
	m.chats[idChat] = Chat{ID: idChat, A: id, B: other, Algorithm: "Camellia", Mode: "CTR", Padding: "PKCS7"}
	return idChat, true, nil
}
func (m *MemoryRepository) CreateChat(id, other int, algorithm, mode, padding string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.contacts[pair(id, other)]
	if !ok || !c.accepted {
		return "", ErrForbidden
	}
	chatID := Token()
	m.chats[chatID] = Chat{ID: chatID, A: id, B: other, Algorithm: algorithm, Mode: mode, Padding: padding}
	return chatID, nil
}
func (m *MemoryRepository) Close(id int, chatID string) (Chat, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	c, ok := m.chats[chatID]
	if !ok || (c.A != id && c.B != id) {
		return Chat{}, ErrNotFound
	}
	delete(m.chats, chatID)
	return c, nil
}
func (m *MemoryRepository) RegisterOffline(id int, public string) ([]int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if current, ok := m.offline[id]; ok && current != public {
		return nil, ErrConflict
	}
	_, exists := m.offline[id]
	m.offline[id] = public
	if exists {
		return nil, nil
	}
	ids := []int{}
	for _, c := range m.chats {
		if c.A == id {
			ids = append(ids, c.B)
		} else if c.B == id {
			ids = append(ids, c.A)
		}
	}
	return ids, nil
}
func (m *MemoryRepository) OfflinePublic(id int) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	key, ok := m.offline[id]
	if !ok {
		return "", ErrNotFound
	}
	return key, nil
}
func (m *MemoryRepository) CancelOffline(chat, epoch, id string, expires int64) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.cancelled[memoryCancel{chat, epoch, id}] = true
	return nil
}
func (m *MemoryRepository) OfflineCanceled(chat, epoch, id string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.cancelled[memoryCancel{chat, epoch, id}]
}
