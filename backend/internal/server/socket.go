package server

import (
	"encoding/hex"
	"encoding/json"
	"net/http"
	"sync"
	"time"

	"coursework/internal/contract"
	"coursework/internal/store"

	"github.com/gorilla/websocket"
	amqp "github.com/rabbitmq/amqp091-go"
)

const chunkBytes = 65536
const maxChunks = 802

var upgrader = websocket.Upgrader{CheckOrigin: sameOrigin}

func (s *Server) socket(w http.ResponseWriter, r *http.Request, id int, key string) {
	ch, err := s.relay.broker.Channel()
	if err != nil {
		bad(w, 503, "Брокер недоступен")
		return
	}
	defer ch.Close()
	if err = ch.Confirm(false); err != nil {
		bad(w, 503, "Ошибка настройки очереди")
		return
	}
	if err = ch.Qos(64, 0, false); err != nil {
		bad(w, 503, "Ошибка настройки очереди")
		return
	}
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	p := &peer{
		id: id, token: key, ws: ws, pending: map[string]delivery{}, buffered: map[string][]amqp.Delivery{},
		returned: ch.NotifyReturn(make(chan amqp.Return, 1)),
	}
	done := make(chan struct{})
	defer func() {
		close(done)
		ws.Close()
		s.relay.mu.Lock()
		s.relay.detach(p)
		s.relay.mu.Unlock()
		if p.inbox != nil {
			_ = p.inbox.Close()
		}
	}()
	ws.SetReadLimit(100000)
	_ = ws.SetReadDeadline(time.Now().Add(45 * time.Second))
	ws.SetPongHandler(func(string) error { return ws.SetReadDeadline(time.Now().Add(45 * time.Second)) })
	s.relay.mu.Lock()
	if current, _ := s.auth(r); current != id {
		s.relay.mu.Unlock()
		return
	}
	if old := s.relay.peers[id]; old != nil {
		s.relay.detach(old)
		_ = old.ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(4001, "Connection replaced"), time.Now().Add(time.Second))
		old.ws.Close()
	}
	s.relay.peers[id] = p
	s.relay.send(id, event{Type: "connected"})
	s.relay.mu.Unlock()
	go func() {
		ticker := time.NewTicker(15 * time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ticker.C:
				if current, _ := s.auth(r); current != id {
					ws.Close()
					return
				}
				if err := ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)); err != nil {
					ws.Close()
					return
				}
			}
		}
	}()
	for {
		var m event
		_, data, err := ws.ReadMessage()
		if err != nil || contract.ValidateClientEvent(data) != nil || json.Unmarshal(data, &m) != nil {
			return
		}
		s.relay.mu.Lock()
		if s.relay.peers[id] == p {
			s.handle(p, ch, m, done)
		}
		s.relay.mu.Unlock()
	}
}

func (s *Server) handle(p *peer, ch *amqp.Channel, m event, done <-chan struct{}) {
	id := p.id
	if m.Type == "ack" {
		if d, ok := p.pending[m.Ack]; ok {
			if d.d.Ack(false) != nil {
				p.ws.Close()
			}
			delete(p.pending, m.Ack)
		}
		return
	}
	if m.Type == "listen" || m.Type == "fragment" || m.Type == "cancel" {
		s.handleDelivery(p, ch, m, done)
		return
	}
	rm := s.relay.rooms[m.Chat]
	c, err := s.store.Lookup(id, m.Chat)
	fail := func() { s.relay.send(id, event{Type: "error", Chat: m.Chat, Epoch: m.Epoch, ID: m.ID, Index: m.Index}) }
	if err != nil {
		fail()
		return
	}
	if m.Type == "join" {
		if rm == nil {
			rm = &room{chat: c, joined: map[int]bool{}}
			s.relay.rooms[c.ID] = rm
		}
		if !rm.joined[id] {
			rm.joined[id] = true
			s.relay.reset(rm)
		}
		s.flushDeliveries(p, c.ID)
		return
	}
	if rm == nil || !rm.joined[id] {
		fail()
		return
	}
	other := rm.chat.Other(id)
	switch m.Type {
	case "leave", "leave-both":
		delete(rm.joined, id)
		if m.Type == "leave-both" {
			delete(rm.joined, other)
			s.relay.reset(rm, id, other)
		} else {
			s.relay.reset(rm, id)
		}
		if len(rm.joined) == 0 {
			delete(s.relay.rooms, c.ID)
		}
		return
	}
	if m.Epoch != rm.epoch {
		fail()
		return
	}
	if !rm.joined[other] {
		fail()
		return
	}
	switch m.Type {
	case "rekey":
		s.relay.reset(rm)
	case "public":
		bytes, err := hex.DecodeString(m.Public)
		if err != nil || len(bytes) != 256 || rm.public[id] != "" {
			fail()
			return
		}
		rm.public[id] = m.Public
		if rm.public[other] != "" {
			s.relay.send(id, event{Type: "public", Chat: c.ID, Epoch: rm.epoch, Public: rm.public[other], From: other})
			s.relay.send(other, event{Type: "public", Chat: c.ID, Epoch: rm.epoch, Public: rm.public[id], From: id})
		}
	case "ready":
		if rm.public[id] == "" || rm.public[other] == "" {
			fail()
			return
		}
		rm.ready[id] = true
		if rm.ready[other] {
			for _, target := range []int{id, other} {
				s.relay.send(target, event{Type: "ready", Chat: c.ID, Epoch: rm.epoch})
			}
		}
	default:
		fail()
	}
}
func hexID(id string) bool {
	if len(id) != 32 {
		return false
	}
	_, err := hex.DecodeString(id)
	return err == nil
}

type relayState struct {
	broker *amqp.Connection
	mu     sync.Mutex
	peers  map[int]*peer
	rooms  map[string]*room
}

func newRelayState(broker *amqp.Connection) *relayState {
	return &relayState{broker: broker, peers: map[int]*peer{}, rooms: map[string]*room{}}
}

type room struct {
	chat   store.Chat
	epoch  string
	joined map[int]bool
	public map[int]string
	ready  map[int]bool
}
type peer struct {
	id       int
	token    string
	ws       *websocket.Conn
	pending  map[string]delivery
	buffered map[string][]amqp.Delivery
	returned <-chan amqp.Return
	inbox    *amqp.Channel
}
type delivery struct {
	m event
	d amqp.Delivery
}
type event struct {
	Type   string `json:"type"`
	Chat   string `json:"chat,omitempty"`
	Epoch  string `json:"epoch,omitempty"`
	ID     string `json:"id,omitempty"`
	Public string `json:"public,omitempty"`
	Index  int    `json:"index"`
	Count  int    `json:"count,omitempty"`
	Data   string `json:"data,omitempty"`
	From   int    `json:"from,omitempty"`
	Ack    string `json:"ack,omitempty"`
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
func (s *relayState) close(c store.Chat) {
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
func (s *relayState) reset(rm *room, departed ...int) {
	rm.epoch = store.Token()
	rm.public = map[int]string{}
	rm.ready = map[int]bool{}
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
