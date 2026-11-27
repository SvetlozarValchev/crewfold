package roomcli

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"strings"
	"testing"

	"crewfold/internal/appdirs"
	"crewfold/internal/buildinfo"
	"crewfold/internal/room"
)

func TestReceiveCatchesUpPagesAndLeavesArrivalsForNextWake(t *testing.T) {
	cwd, _ := os.Getwd()
	read := int64(0)
	latest := int64(1203)
	pages := 0
	client := callerFunc(func(_ context.Context, method string, in, out any) error {
		switch method {
		case "room.snapshot":
			req := in.(room.ListMessagesInput)
			snapshot := room.Snapshot{Room: room.Room{Slug: "shared", LastSequence: latest}, Participants: []room.Participant{{ID: "reader", Handle: "reader", WorkingDirectory: cwd, Status: "joined", LastReadSequence: read, JoinedAt: "2026-11-12T00:00:00Z"}}}
			if req.Through > 0 {
				pages++
				if req.Through-req.After > 500 {
					t.Fatal("unbounded page")
				}
				for seq := req.After + 1; seq <= req.Through; seq++ {
					if seq == 23 {
						continue
					} // deleted sequence
					msg := room.Message{Sequence: seq, Body: fmt.Sprintf("event-%d!", seq), SenderHandle: "owner"}
					if seq == 2 {
						msg.CreatedAt = "2026-11-11T23:59:59Z"
					}
					if seq == 4 {
						msg.ParticipantID = "reader"
					}
					if seq == 5 {
						msg.SenderKind = "system"
					}
					snapshot.Messages = append(snapshot.Messages, msg)
				}
				latest = 1204 // arrives after the initial high-water snapshot
				snapshot.Room.LastSequence = latest
			}
			*out.(*room.Snapshot) = snapshot
		case "participant.ack":
			read = in.(room.AckInput).Through
		default:
			t.Fatalf("unexpected method %s", method)
		}
		return nil
	})
	var stdout, stderr bytes.Buffer
	app := New(&stdout, &stderr, buildinfo.Info{})
	// An old fixed-range notification must catch up, not process obsolete work.
	if code := app.room(context.Background(), client, []string{"receive", "shared", "--after", "2", "--through", "3"}, appdirs.Paths{}, false); code != 0 {
		t.Fatal(stderr.String())
	}
	if pages != 3 || read != 1203 {
		t.Fatalf("pages=%d read=%d", pages, read)
	}
	for _, included := range []string{"event-1!", "event-500!", "event-1001!", "event-1203!"} {
		if !strings.Contains(stdout.String(), included) {
			t.Fatalf("omitted %s", included)
		}
	}
	for _, excluded := range []string{"event-2!", "event-4!", "event-5!", "event-23!", "event-1204!"} {
		if strings.Contains(stdout.String(), excluded) {
			t.Fatalf("included %s", excluded)
		}
	}
	stdout.Reset()
	if code := app.room(context.Background(), client, []string{"receive", "shared"}, appdirs.Paths{}, false); code != 0 || read != 1204 || !strings.Contains(stdout.String(), "event-1204!") {
		t.Fatalf("next receive: %s %s", stdout.String(), stderr.String())
	}
	stdout.Reset()
	if code := app.room(context.Background(), client, []string{"receive", "shared", "--after", "0", "--through", "1000"}, appdirs.Paths{}, false); code != 0 || stdout.String() != "No unread room messages.\n" {
		t.Fatalf("old wake replayed: %s %s", stdout.String(), stderr.String())
	}
}
