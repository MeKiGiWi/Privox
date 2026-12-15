package main

import (
	"encoding/hex"
	"encoding/json"
	"net/http"
	"time"

	"coursework/internal/contract"
	"github.com/gorilla/websocket"
	amqp "github.com/rabbitmq/amqp091-go"
)

const chunkBytes = 65536
const maxChunks = 260

var upgrader = websocket.Upgrader{CheckOrigin: sameOrigin}

func (s *server) socket(w http.ResponseWriter, r *http.Request, id int, key string) {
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
		id: id, token: key, ws: ws, pending: map[string]delivery{},
		returned: ch.NotifyReturn(make(chan amqp.Return, 1)),
	}
	done := make(chan struct{})
	defer func() {
		close(done)
		ws.Close()
		s.relay.mu.Lock()
		s.relay.detach(p)
		s.relay.mu.Unlock()
		if p.offline != nil {
			_ = p.offline.Close()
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

func (s *server) handle(p *peer, ch *amqp.Channel, m event, done <-chan struct{}) {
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
	if m.Type == "offline-listen" || m.Offline {
		s.handleOffline(p, ch, m, done)
		return
	}
	rm := s.relay.rooms[m.Chat]
	c, err := s.relay.lookup(id, m.Chat)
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
	case "cancel":
		if !hexID(m.ID) {
			fail()
			return
		}
		if len(rm.canceled) >= 4096 {
			s.relay.reset(rm)
			return
		}
		rm.canceled[m.ID] = true
		s.relay.discard(rm, m.ID)
		s.relay.send(other, event{Type: "cancel", Chat: c.ID, Epoch: rm.epoch, ID: m.ID})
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
