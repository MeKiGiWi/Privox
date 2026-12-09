package main

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"time"

	"coursework/internal/catalog"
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
	q, err := ch.QueueDeclare("", false, true, true, false, amqp.Table{"x-message-ttl": int32(120000), "x-max-length": int32(1024), "x-overflow": "reject-publish"})
	if err != nil {
		bad(w, 503, "Ошибка создания очереди")
		return
	}
	consumer := catalog.Token()
	consuming := false
	defer func() {
		if consuming {
			// RabbitMQ deletes this auto-delete queue after canceling its only consumer.
			_ = ch.Cancel(consumer, false)
		} else {
			_, _ = ch.QueueDelete(q.Name, false, false, false)
		}
	}()
	if err = ch.Confirm(false); err != nil {
		bad(w, 503, "Ошибка настройки очереди")
		return
	}
	if err = ch.Qos(64, 0, false); err != nil {
		bad(w, 503, "Ошибка настройки очереди")
		return
	}
	stream, err := ch.Consume(q.Name, consumer, false, true, false, false, nil)
	if err != nil {
		bad(w, 503, "Ошибка запуска потребителя")
		return
	}
	consuming = true
	ws, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	p := &peer{
		id: id, token: key, ws: ws, queue: q.Name, pending: map[string]delivery{},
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
	go s.consume(p, stream, done)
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

func (s *server) consume(p *peer, stream <-chan amqp.Delivery, done <-chan struct{}) {
	defer p.ws.Close()
	for {
		select {
		case <-done:
			return
		case d, ok := <-stream:
			if !ok {
				return
			}
			var m event
			if json.Unmarshal(d.Body, &m) != nil {
				_ = d.Reject(false)
				continue
			}
			s.relay.mu.Lock()
			rm := s.relay.rooms[m.Chat]
			if s.relay.peers[p.id] != p || rm == nil || rm.epoch != m.Epoch || !rm.ready[m.From] || !rm.ready[p.id] || rm.chat.Other(m.From) != p.id || rm.canceled[m.ID] {
				_ = d.Ack(false)
			} else {
				m.Ack = catalog.Token()
				d.Body = nil
				p.pending[m.Ack] = delivery{event{Chat: m.Chat, Epoch: m.Epoch, ID: m.ID}, d}
				if !s.relay.send(p.id, m) {
					s.relay.mu.Unlock()
					return
				}
				ack := m.Ack
				time.AfterFunc(45*time.Second, func() {
					s.relay.mu.Lock()
					defer s.relay.mu.Unlock()
					if _, ok := p.pending[ack]; s.relay.peers[p.id] == p && ok {
						p.ws.Close()
					}
				})
			}
			s.relay.mu.Unlock()
		}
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
	case "received":
		if rm.ready[id] && rm.ready[other] && hexID(m.ID) && !rm.canceled[m.ID] {
			s.relay.send(other, event{Type: "received", Chat: c.ID, Epoch: rm.epoch, ID: m.ID, From: id})
		}
	case "fragment":
		target := s.relay.peers[other]
		if !rm.ready[id] || !rm.ready[other] || target == nil || !hexID(m.ID) || rm.canceled[m.ID] || m.Count < 1 || m.Count > maxChunks || m.Index < 0 || m.Index >= m.Count || len(m.Data) > base64.StdEncoding.EncodedLen(chunkBytes) {
			fail()
			return
		}
		payload, err := base64.StdEncoding.DecodeString(m.Data)
		if err != nil || len(payload) == 0 || (m.Index < m.Count-1 && len(payload) != chunkBytes) {
			fail()
			return
		}
		m.From = id
		m.Ack = ""
		m.Public = ""
		body, err := json.Marshal(m)
		if err != nil {
			fail()
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		confirmation, err := ch.PublishWithDeferredConfirmWithContext(ctx, "", target.queue, true, false, amqp.Publishing{
			ContentType: "application/json", Body: body, DeliveryMode: amqp.Transient,
		})
		if err != nil {
			fail()
			return
		}
		ok, err := confirmation.WaitContext(ctx)
		if err != nil {
			p.ws.Close()
			return
		}
		// RabbitMQ returns an unroutable mandatory delivery before confirming it.
		select {
		case <-p.returned:
			fail()
			return
		default:
		}
		if !ok {
			fail()
			return
		}
		s.relay.send(id, event{Type: "published", Chat: c.ID, Epoch: rm.epoch, ID: m.ID, Index: m.Index})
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
