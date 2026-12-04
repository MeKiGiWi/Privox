package main

import (
	"database/sql"
	"sync"
	"time"

	"coursework/internal/catalog"
	"github.com/gorilla/websocket"
	amqp "github.com/rabbitmq/amqp091-go"
)

type relayState struct {
	db      *sql.DB
	broker  *amqp.Connection
	catalog *catalog.Catalog
	mu      sync.Mutex
	peers   map[int]*peer
	rooms   map[string]*room
}

func newRelayState(db *sql.DB, broker *amqp.Connection, c *catalog.Catalog) *relayState {
	return &relayState{db: db, broker: broker, catalog: c, peers: map[int]*peer{}, rooms: map[string]*room{}}
}

type room struct {
	chat     catalog.Chat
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

func (s *relayState) lookup(id int, chat string) (catalog.Chat, error) {
	return s.catalog.Lookup(id, chat)
}
func (s *relayState) logout(id int, key string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if p := s.peers[id]; p != nil && p.token == key {
		s.detach(p)
		p.ws.Close()
	}
}
func (s *relayState) notify(ids ...int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, id := range ids {
		s.send(id, event{Type: "refresh"})
	}
}
func (s *relayState) close(c catalog.Chat) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if rm := s.rooms[c.ID]; rm != nil {
		clear(rm.joined)
		s.reset(rm, c.A, c.B)
		delete(s.rooms, c.ID)
	}
	s.send(c.A, event{Type: "refresh"})
	s.send(c.B, event{Type: "refresh"})
}
func (s *relayState) send(id int, m event) bool {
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

func (s *server) send(id int, m event) bool                        { return s.relay.send(id, m) }
func (s *server) lookup(id int, chat string) (catalog.Chat, error) { return s.relay.lookup(id, chat) }
func (s *server) detach(p *peer)                                   { s.relay.detach(p) }
func (s *relayState) detach(p *peer) {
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
func (s *server) reset(rm *room, departed ...int) { s.relay.reset(rm, departed...) }
func (s *relayState) reset(rm *room, departed ...int) {
	s.discard(rm, "")
	rm.epoch = catalog.Token()
	rm.public = map[int]string{}
	rm.ready = map[int]bool{}
	rm.canceled = map[string]bool{}
	for id := range rm.joined {
		kind := "waiting"
		if rm.joined[rm.chat.Other(id)] {
			kind = "exchange"
		}
		s.send(id, event{Type: kind, Chat: rm.chat.ID, Epoch: rm.epoch})
	}
	for _, id := range departed {
		s.send(id, event{Type: "left", Chat: rm.chat.ID, Epoch: rm.epoch})
	}
}
func (s *server) discard(rm *room, id string) { s.relay.discard(rm, id) }
func (s *relayState) discard(rm *room, id string) {
	for _, user := range []int{rm.chat.A, rm.chat.B} {
		if p := s.peers[user]; p != nil {
			for ack, d := range p.pending {
				if d.m.Chat == rm.chat.ID && d.m.Epoch == rm.epoch && (id == "" || d.m.ID == id) {
					_ = d.d.Ack(false)
					delete(p.pending, ack)
				}
			}
		}
	}
}

func affected(result sql.Result, err error) bool {
	if err != nil {
		return false
	}
	n, err := result.RowsAffected()
	return err == nil && n > 0
}
