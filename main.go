package main

import (
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/go-redis/redis/v8"
	"github.com/google/uuid"
	"github.com/gorilla/mux"
	"github.com/gorilla/websocket"
)

var (
	ctx      = context.Background()
	rdb      *redis.Client
	upgrader = websocket.Upgrader{
		CheckOrigin: func(r *http.Request) bool {
			return true
		},
	}
	clients    = make(map[string]*Client) // userID -> Client
	clientsMux sync.RWMutex
)

type Client struct {
	conn     *websocket.Conn
	username string
	userID   string
}

type Message struct {
	ID        string                 `json:"id"`
	Type      string                 `json:"type"`
	From      string                 `json:"from"`   // sender username
	FromID    string                 `json:"fromId"` // sender userID
	To        string                 `json:"to"`     // recipient username (empty for group)
	ToID      string                 `json:"toId"`   // recipient userID (empty for group)
	Content   string                 `json:"content"`
	Timestamp int64                  `json:"timestamp"`
	Channel   string                 `json:"channel"` // "general" or "dm:userID1:userID2"
	Edited    bool                   `json:"edited,omitempty"`
	Deleted   bool                   `json:"deleted,omitempty"`
	FileURL   string                 `json:"fileUrl,omitempty"`
	FileName  string                 `json:"fileName,omitempty"`
	FileType  string                 `json:"fileType,omitempty"`
	Reactions map[string][]string    `json:"reactions,omitempty"`
	Metadata  map[string]interface{} `json:"metadata,omitempty"`
}

type UserInfo struct {
	UserID   string `json:"userId"`
	Username string `json:"username"`
	Status   string `json:"status"` // online/offline
}

func initRedis() {
	rdb = redis.NewClient(&redis.Options{
		Addr:     "localhost:6379",
		Password: "",
		DB:       0,
	})

	_, err := rdb.Ping(ctx).Result()
	if err != nil {
		log.Fatal("Failed to connect to Redis:", err)
	}
	log.Println("Connected to Redis")

	// Clear all old messages on server start
	err = rdb.FlushDB(ctx).Err()
	if err != nil {
		log.Println("Warning: Failed to flush Redis:", err)
	} else {
		log.Println("Cleared all old messages from Redis")
	}
}

func main() {
	initRedis()

	// Create uploads directory
	os.MkdirAll("./web/uploads", 0755)

	r := mux.NewRouter()
	r.HandleFunc("/ws", handleWebSocket)
	r.HandleFunc("/api/users", handleGetUsers).Methods("GET")
	r.HandleFunc("/api/history/{channel}", handleHistory).Methods("GET")
	r.HandleFunc("/api/upload", handleUpload).Methods("POST")

	fs := http.FileServer(http.Dir("./web"))
	r.PathPrefix("/").Handler(fs)

	log.Println("Server started on :8080")
	log.Fatal(http.ListenAndServe(":8080", r))
}

func handleGetUsers(w http.ResponseWriter, r *http.Request) {
	clientsMux.RLock()
	defer clientsMux.RUnlock()

	users := []UserInfo{}
	for _, client := range clients {
		users = append(users, UserInfo{
			UserID:   client.userID,
			Username: client.username,
			Status:   "online",
		})
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(users)
}

func handleHistory(w http.ResponseWriter, r *http.Request) {
	vars := mux.Vars(r)
	channel := vars["channel"]

	// Get messages from Redis (sorted set)
	messagesJSON, err := rdb.ZRevRange(ctx, "msgs:"+channel, 0, 99).Result()
	if err != nil {
		json.NewEncoder(w).Encode([]Message{})
		return
	}

	messages := []Message{}
	for _, msgJSON := range messagesJSON {
		var msg Message
		json.Unmarshal([]byte(msgJSON), &msg)
		messages = append(messages, msg)
	}

	// Reverse to get chronological order
	for i, j := 0, len(messages)-1; i < j; i, j = i+1, j-1 {
		messages[i], messages[j] = messages[j], messages[i]
	}

	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(messages)
}

func handleUpload(w http.ResponseWriter, r *http.Request) {
	file, header, err := r.FormFile("file")
	if err != nil {
		http.Error(w, "Failed to read file", http.StatusBadRequest)
		return
	}
	defer file.Close()

	ext := filepath.Ext(header.Filename)
	filename := uuid.New().String() + ext
	filePath := filepath.Join("./web/uploads", filename)

	dst, err := os.Create(filePath)
	if err != nil {
		http.Error(w, "Failed to save file", http.StatusInternalServerError)
		return
	}
	defer dst.Close()

	io.Copy(dst, file)

	response := map[string]string{
		"url":      "/uploads/" + filename,
		"filename": header.Filename,
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(response)
}

func handleWebSocket(w http.ResponseWriter, r *http.Request) {
	conn, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		log.Println(err)
		return
	}
	defer conn.Close()

	client := &Client{
		conn:   conn,
		userID: uuid.New().String(),
	}

	defer func() {
		if client.username != "" {
			// Remove from clients map
			clientsMux.Lock()
			delete(clients, client.userID)
			clientsMux.Unlock()

			// Send offline status
			broadcastUserStatus(client.userID, client.username, "offline")
		}
	}()

	for {
		_, msgData, err := conn.ReadMessage()
		if err != nil {
			log.Println("Read error:", err)
			return
		}

		var msg Message
		if err := json.Unmarshal(msgData, &msg); err != nil {
			log.Println("JSON unmarshal error:", err)
			continue
		}

		msg.ID = uuid.New().String()
		msg.Timestamp = time.Now().UnixMilli()
		msg.FromID = client.userID

		// Set client username on first message
		if client.username == "" && msg.From != "" {
			client.username = msg.From

			// Add to clients map
			clientsMux.Lock()
			clients[client.userID] = client
			clientsMux.Unlock()

			// Send online status to all
			broadcastUserStatus(client.userID, client.username, "online")

			// Send current user list to the new client
			sendUserList(client)
		}

		// Handle different message types
		switch msg.Type {
		case "text", "file":
			// Determine channel (group or DM)
			if msg.ToID != "" {
				// Private message
				msg.Channel = getDMChannel(msg.FromID, msg.ToID)
				saveMessageToRedis(&msg)
				sendToUser(msg.ToID, &msg)
				sendToUser(msg.FromID, &msg) // Echo back to sender
			} else {
				// Group message
				msg.Channel = "general"
				saveMessageToRedis(&msg)
				broadcastToAll(&msg, nil)
			}

		case "delete":
			messageID := msg.Content
			deleteMessageInRedis(msg.Channel, messageID)

			deletedMsg := Message{
				ID:      messageID,
				Type:    "delete",
				Deleted: true,
			}

			if msg.ToID != "" {
				sendToUser(msg.ToID, &deletedMsg)
				sendToUser(msg.FromID, &deletedMsg)
			} else {
				broadcastToAll(&deletedMsg, nil)
			}

		case "edit":
			if msg.Metadata != nil {
				if originalID, ok := msg.Metadata["originalId"].(string); ok {
					editedMsg := updateMessageInRedis(msg.Channel, originalID, msg.Content)

					if editedMsg != nil {
						editedMsg.Type = "edit"

						if msg.ToID != "" {
							sendToUser(msg.ToID, editedMsg)
							sendToUser(msg.FromID, editedMsg)
						} else {
							broadcastToAll(editedMsg, nil)
						}
					}
				}
			}

		case "typing":
			if msg.ToID != "" {
				// Send typing to specific user
				sendToUser(msg.ToID, &msg)
			} else {
				// Broadcast typing to all
				broadcastToAll(&msg, client)
			}

		case "reaction":
			if msg.Metadata != nil {
				if messageID, ok := msg.Metadata["messageId"].(string); ok {
					reactionMsg := addReactionInRedis(msg.Channel, messageID, msg.Content, msg.From)

					if reactionMsg != nil {
						reactionMsg.Type = "reaction"

						if msg.ToID != "" {
							sendToUser(msg.ToID, reactionMsg)
							sendToUser(msg.FromID, reactionMsg)
						} else {
							broadcastToAll(reactionMsg, nil)
						}
					}
				}
			}
		}
	}
}

func getDMChannel(userID1, userID2 string) string {
	if userID1 < userID2 {
		return "dm:" + userID1 + ":" + userID2
	}
	return "dm:" + userID2 + ":" + userID1
}

func saveMessageToRedis(msg *Message) {
	msgJSON, _ := json.Marshal(msg)
	// Store with timestamp as score (sorted set)
	rdb.ZAdd(ctx, "msgs:"+msg.Channel, &redis.Z{
		Score:  float64(msg.Timestamp),
		Member: msgJSON,
	})
	// Set expiry for 24 hours (optional - remove this line to keep messages)
	rdb.Expire(ctx, "msgs:"+msg.Channel, 24*time.Hour)
}

func deleteMessageInRedis(channel, messageID string) {
	messagesJSON, _ := rdb.ZRange(ctx, "msgs:"+channel, 0, -1).Result()

	for _, msgJSON := range messagesJSON {
		var msg Message
		json.Unmarshal([]byte(msgJSON), &msg)

		if msg.ID == messageID {
			msg.Deleted = true
			updatedJSON, _ := json.Marshal(msg)

			rdb.ZRem(ctx, "msgs:"+channel, msgJSON)
			rdb.ZAdd(ctx, "msgs:"+channel, &redis.Z{
				Score:  float64(msg.Timestamp),
				Member: updatedJSON,
			})
			break
		}
	}
}

func updateMessageInRedis(channel, messageID, newContent string) *Message {
	messagesJSON, _ := rdb.ZRange(ctx, "msgs:"+channel, 0, -1).Result()

	for _, msgJSON := range messagesJSON {
		var msg Message
		json.Unmarshal([]byte(msgJSON), &msg)

		if msg.ID == messageID {
			msg.Content = newContent
			msg.Edited = true
			updatedJSON, _ := json.Marshal(msg)

			rdb.ZRem(ctx, "msgs:"+channel, msgJSON)
			rdb.ZAdd(ctx, "msgs:"+channel, &redis.Z{
				Score:  float64(msg.Timestamp),
				Member: updatedJSON,
			})
			return &msg
		}
	}
	return nil
}

func addReactionInRedis(channel, messageID, reaction, username string) *Message {
	messagesJSON, _ := rdb.ZRange(ctx, "msgs:"+channel, 0, -1).Result()

	for _, msgJSON := range messagesJSON {
		var msg Message
		json.Unmarshal([]byte(msgJSON), &msg)

		if msg.ID == messageID {
			if msg.Reactions == nil {
				msg.Reactions = make(map[string][]string)
			}

			users := msg.Reactions[reaction]
			found := false
			for i, user := range users {
				if user == username {
					users = append(users[:i], users[i+1:]...)
					found = true
					break
				}
			}

			if !found {
				users = append(users, username)
			}

			if len(users) == 0 {
				delete(msg.Reactions, reaction)
			} else {
				msg.Reactions[reaction] = users
			}

			updatedJSON, _ := json.Marshal(msg)
			rdb.ZRem(ctx, "msgs:"+channel, msgJSON)
			rdb.ZAdd(ctx, "msgs:"+channel, &redis.Z{
				Score:  float64(msg.Timestamp),
				Member: updatedJSON,
			})
			return &msg
		}
	}
	return nil
}

func sendToUser(userID string, msg *Message) {
	clientsMux.RLock()
	client, exists := clients[userID]
	clientsMux.RUnlock()

	if exists {
		msgJSON, _ := json.Marshal(msg)
		client.conn.WriteMessage(websocket.TextMessage, msgJSON)
	}
}

func broadcastToAll(msg *Message, excludeClient *Client) {
	msgJSON, _ := json.Marshal(msg)

	clientsMux.RLock()
	defer clientsMux.RUnlock()

	for _, client := range clients {
		if excludeClient != nil && client.userID == excludeClient.userID {
			continue
		}
		client.conn.WriteMessage(websocket.TextMessage, msgJSON)
	}
}

func broadcastUserStatus(userID, username, status string) {
	statusMsg := Message{
		Type:    "status",
		FromID:  userID,
		From:    username,
		Content: status,
	}
	broadcastToAll(&statusMsg, nil)
}

func sendUserList(client *Client) {
	clientsMux.RLock()
	defer clientsMux.RUnlock()

	for _, c := range clients {
		if c.userID != client.userID {
			msg := Message{
				Type:    "status",
				FromID:  c.userID,
				From:    c.username,
				Content: "online",
			}
			msgJSON, _ := json.Marshal(msg)
			client.conn.WriteMessage(websocket.TextMessage, msgJSON)
		}
	}
}
