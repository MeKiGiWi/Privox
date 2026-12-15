package main

import (
	"context"
	"coursework/internal/catalog"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"time"

	amqp "github.com/rabbitmq/amqp091-go"
)

const deliveryTTL = 7 * 24 * time.Hour

func validHex(value string, size int) bool {
	if len(value) != size*2 {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

func deliveryQueue(ch *amqp.Channel, id int) (amqp.Queue, error) {
	return ch.QueueDeclare(fmt.Sprintf("deliveries.%d", id), true, false, false, false, amqp.Table{
		"x-message-ttl": int32(deliveryTTL / time.Millisecond), "x-max-length": int32(1024),
		"x-max-length-bytes": int32(80 * 1024 * 1024), "x-overflow": "reject-publish", "x-single-active-consumer": true,
	})
}

func (s *server) handleDelivery(p *peer, ch *amqp.Channel, m event, done <-chan struct{}) {
	fail := func() {
		s.relay.send(p.id, event{Type: "error", Chat: m.Chat, Epoch: m.Epoch, ID: m.ID, Index: m.Index})
	}
	if m.Type == "listen" {
		if p.inbox != nil {
			return
		}
		inbox, err := s.relay.broker.Channel()
		if err != nil {
			fail()
			return
		}
		q, err := deliveryQueue(inbox, p.id)
		if err == nil {
			err = inbox.Qos(1025, 0, false)
		}
		if err != nil {
			_ = inbox.Close()
			fail()
			return
		}
		deliveries, err := inbox.Consume(q.Name, "", false, false, false, false, nil)
		if err != nil {
			_ = inbox.Close()
			fail()
			return
		}
		p.inbox = inbox
		s.relay.send(p.id, event{Type: "deliveries-ready"})
		go s.consumeDeliveries(p, deliveries, done)
		return
	}
	if !validHex(m.Epoch, 24) || !hexID(m.ID) {
		fail()
		return
	}
	c, err := s.relay.lookup(p.id, m.Chat)
	if err != nil {
		fail()
		return
	}
	other := c.Other(p.id)
	if m.Type == "cancel" {
		if err = s.relay.catalog.CancelDelivery(m.Chat, m.Epoch, m.ID, time.Now().Add(deliveryTTL).Unix()); err != nil {
			fail()
			return
		}
		for _, uid := range []int{p.id, other} {
			if client := s.relay.peers[uid]; client != nil {
				for ack, d := range client.pending {
					if d.m.Chat == m.Chat && d.m.Epoch == m.Epoch && d.m.ID == m.ID {
						_ = d.d.Ack(false)
						delete(client.pending, ack)
					}
				}
			}
		}
		s.relay.send(other, event{Type: "cancel", Chat: m.Chat, Epoch: m.Epoch, ID: m.ID})
		return
	}
	if m.Type != "fragment" || p.inbox == nil || m.Count < 1 || m.Count > maxChunks ||
		m.Index < 0 || m.Index >= m.Count || len(m.Data) > base64.StdEncoding.EncodedLen(chunkBytes) {
		fail()
		return
	}
	data, err := base64.StdEncoding.DecodeString(m.Data)
	if err != nil || len(data) == 0 || (m.Index < m.Count-1 && len(data) != chunkBytes) {
		fail()
		return
	}
	if s.deliveryCanceled(m) {
		fail()
		return
	}
	q, err := deliveryQueue(ch, other)
	if err != nil {
		fail()
		return
	}
	m.From = p.id
	m.Ack = ""
	m.Public = ""
	body, err := json.Marshal(m)
	if err != nil {
		fail()
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	confirmation, err := ch.PublishWithDeferredConfirmWithContext(ctx, "", q.Name, true, false, amqp.Publishing{
		ContentType: "application/json", Body: body, DeliveryMode: amqp.Persistent,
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
	s.relay.send(p.id, event{Type: "published", Chat: m.Chat, Epoch: m.Epoch, ID: m.ID, Index: m.Index})
}

func (s *server) deliveryCanceled(m event) bool {
	return s.relay.catalog.DeliveryCanceled(m.Chat, m.Epoch, m.ID)
}

func (s *server) flushDeliveries(p *peer, chat string) {
	buffered := p.buffered[chat]
	delete(p.buffered, chat)
	for _, d := range buffered {
		s.forwardDelivery(p, d)
	}
}

func (s *server) forwardDelivery(p *peer, d amqp.Delivery) {
	var m event
	if json.Unmarshal(d.Body, &m) != nil {
		_ = d.Reject(false)
		return
	}
	c, err := s.relay.lookup(p.id, m.Chat)
	if err != nil || c.Other(p.id) != m.From || s.deliveryCanceled(m) {
		_ = d.Ack(false)
		return
	}
	m.Ack = catalog.Token()
	d.Body = nil
	p.pending[m.Ack] = delivery{event{Chat: m.Chat, Epoch: m.Epoch, ID: m.ID}, d}
	if !s.relay.send(p.id, m) {
		return
	}
	ack := m.Ack
	time.AfterFunc(10*time.Minute, func() {
		s.relay.mu.Lock()
		defer s.relay.mu.Unlock()
		if _, ok := p.pending[ack]; s.relay.peers[p.id] == p && ok {
			p.ws.Close()
		}
	})
}

func (s *server) consumeDeliveries(p *peer, stream <-chan amqp.Delivery, done <-chan struct{}) {
	defer p.ws.Close()
	for {
		select {
		case <-done:
			return
		case d, ok := <-stream:
			if !ok {
				return
			}
			s.relay.mu.Lock()
			if s.relay.peers[p.id] != p {
				s.relay.mu.Unlock()
				_ = d.Reject(true)
				return
			}
			var m event
			if json.Unmarshal(d.Body, &m) != nil {
				_ = d.Reject(false)
			} else if rm := s.relay.rooms[m.Chat]; rm == nil || !rm.joined[p.id] {
				p.buffered[m.Chat] = append(p.buffered[m.Chat], d)
			} else {
				s.forwardDelivery(p, d)
			}
			s.relay.mu.Unlock()
		}
	}
}
