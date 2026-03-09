// Global variables
let username = '';
let userID = '';
let ws = null;
let currentChat = { type: 'group', id: 'general', name: 'General' }; // type: 'group' or 'dm'
let connectedUsers = new Map();
let messagesByChat = new Map(); // chatId -> messages array
let typingTimeout = null;
let editingMessageId = null;

//=== Utility Functions ===//
function getInitials(name) {
    return name.split(' ').map(w => w[0]).join('').toUpperCase().substring(0, 2);
}

function getAvatarColor(name) {
    const colors = ['#5fc3e4', '#e45f7c', '#5fe49d', '#e4c95f', '#a65fe4', '#5f86e4', '#e4845f', '#5fe4d8'];
    let hash = 0;
    for (let i = 0; i < name.length; i++) {
        hash = name.charCodeAt(i) + ((hash << 5) - hash);
    }
    return colors[Math.abs(hash) % colors.length];
}

function formatTime(timestamp) {
    const date = new Date(timestamp);
    return date.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
}

function generateID() {
    return Date.now().toString(36) + Math.random().toString(36).substr(2);
}

function getDMChannel(userId1, userId2) {
    return userId1 < userId2 ? `dm:${userId1}:${userId2}` : `dm:${userId2}:${userId1}`;
}

//=== User Management ===//
function addOrUpdateUser(userId, userName, status = 'online') {
    connectedUsers.set(userId, { username: userName, status: status });
    updateUsersList();
}

function removeUser(userId) {
    const user = connectedUsers.get(userId);
    if (user) {
        user.status = 'offline';
        connectedUsers.set(userId, user);
    }
    updateUsersList();
}

function updateUsersList() {
    const usersList = document.getElementById('usersList');
    const onlineCount = document.getElementById('onlineCount');
    
    usersList.innerHTML = '';
    let onlineUsers = 0;
    
    connectedUsers.forEach((userData, userId) => {
        if (userId === userID) return; // Don't show yourself
        if (userData.status === 'online') onlineUsers++;
        
        const userItem = document.createElement('div');
        userItem.className = 'user-item';
        userItem.onclick = () => openPrivateChat(userId, userData.username);
        userItem.style.cursor = 'pointer';
        
        userItem.innerHTML = `
            <div class="user-avatar" style="background: ${getAvatarColor(userData.username)}">
                ${getInitials(userData.username)}
                <div class="status-indicator ${userData.status === 'offline' ? 'offline' : ''}"></div>
            </div>
            <div class="user-name">${userData.username}</div>
        `;
        usersList.appendChild(userItem);
    });
    
    onlineCount.textContent = `${onlineUsers} user${onlineUsers !== 1 ? 's' : ''} online`;
}

function openPrivateChat(userId, userName) {
    currentChat = { type: 'dm', id: userId, name: userName };
    
    // Update UI header
    document.getElementById('currentRoomName').textContent = userName;
    document.getElementById('onlineCount').textContent = 'Private chat';
    
    // Clear messages and load DM history
    document.getElementById('messagesContainer').innerHTML = '';
    
    const channel = getDMChannel(userID, userId);
    loadMessageHistory(channel);
    
    // Update room selection UI
    document.querySelectorAll('.room-item').forEach(el => el.classList.remove('active'));
}

function openGeneralChat() {
    currentChat = { type: 'group', id: 'general', name: 'General' };
    
    // Update UI header
    document.getElementById('currentRoomName').textContent = 'General';
    updateUsersList();
    
    // Clear messages and load general history
    document.getElementById('messagesContainer').innerHTML = '';
    loadMessageHistory('general');
    
    // Update room selection UI
    document.querySelectorAll('.room-item').forEach(el => el.classList.remove('active'));
    document.querySelector('.room-item[data-room="general"]').classList.add('active');
}

//=== Message Rendering ===//
function createMessageElement(msg) {
    if (msg.deleted) {
        return createDeletedMessage(msg);
    }
    
    const messageDiv = document.createElement('div');
    const isOwn = (msg.from === username) || (msg.fromId === userID);
    messageDiv.className = isOwn ? 'message own' : 'message';
    messageDiv.dataset.messageId = msg.id;
    
    const displayName = msg.from || msg.username || 'Unknown';
    
    messageDiv.innerHTML = `
        <div class="message-avatar" style="background: ${getAvatarColor(displayName)}">
            ${getInitials(displayName)}
        </div>
        <div class="message-content">
            <div class="message-header">
                <span class="message-username">${displayName}</span>
                <span class="message-time">${formatTime(msg.timestamp)}</span>
                ${msg.edited ? '<span class="message-edited">edited</span>' : ''}
            </div>
            <div class="message-bubble">
                ${msg.fileUrl ? createFilePreview(msg) : escapeHtml(msg.content)}
            </div>
            ${msg.reactions ? createReactionsHTML(msg.reactions, msg.id) : ''}
        </div>
        ${isOwn ? createMessageActions(msg.id) : createOtherMessageActions(msg.id)}
    `;
    
    return messageDiv;
}

function createDeletedMessage(msg) {
    const messageDiv = document.createElement('div');
    const isOwn = (msg.from === username) || (msg.fromId === userID);
    messageDiv.className = isOwn ? 'message own deleted' : 'message deleted';
    messageDiv.dataset.messageId = msg.id;
    messageDiv.innerHTML = `
        <div class="message-avatar" style="background: var(--bg-tertiary)"></div>
        <div class="message-content">
            <div class="message-bubble deleted-message">This message was deleted</div>
        </div>
    `;
    return messageDiv;
}

function createFilePreview(msg) {
    if (msg.fileType && msg.fileType.startsWith('image/')) {
        return `<img src="${msg.fileUrl}" alt="${msg.fileName}" class="message-image" onclick="window.open('${msg.fileUrl}', '_blank')">`;
    } else {
        return `
            <div class="message-file" onclick="window.open('${msg.fileUrl}', '_blank')">
                <div class="file-icon">
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"></path>
                        <polyline points="13 2 13 9 20 9"></polyline>
                    </svg>
                </div>
                <div class="file-info">
                    <div class="file-name">${msg.fileName}</div>
                    <div class="file-size">Download</div>
                </div>
            </div>
        `;
    }
}

function createMessageActions(messageId) {
    return `
        <div class="message-actions">
            <button class="message-action-btn" onclick="editMessage('${messageId}')" title="Edit">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path>
                    <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path>
                </svg>
            </button>
            <button class="message-action-btn" onclick="deleteMessage('${messageId}')" title="Delete">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <polyline points="3 6 5 6 21 6"></polyline>
                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>
                </svg>
            </button>
            <button class="message-action-btn like-btn" onclick="showReactionPicker('${messageId}')" title="Like">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path>
                </svg>
            </button>
        </div>
    `;
}

function createOtherMessageActions(messageId) {
    return `
        <div class="message-actions">
            <button class="message-action-btn like-btn" onclick="showReactionPicker('${messageId}')" title="Like">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path>
                </svg>
            </button>
        </div>
    `;
}

function createReactionsHTML(reactions, messageId) {
    if (!reactions || Object.keys(reactions).length === 0) return '';
    
    let html = '<div class="message-reactions">';
    for (const [reactionText, users] of Object.entries(reactions)) {
        const isActive = users.includes(username);
        html += `
            <div class="reaction ${isActive ? 'active' : ''}" onclick="toggleReaction('${messageId}', '${reactionText}')">
                <span class="reaction-text">${reactionText}</span>
                <span class="reaction-count">${users.length}</span>
            </div>
        `;
    }
    html += '</div>';
    return html;
}

function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
}

//=== Message Operations ===//
function sendMessage() {
    const input = document.getElementById('messageInput');
    const content = input.value.trim();
    
    if (!content || !ws) return;
    
    const msg = {
        from: username,
        content: content
    };
    
    if (currentChat.type === 'dm') {
        // Private message
        msg.type = 'text';
        msg.toID = currentChat.id;
        msg.to = currentChat.name;
    } else {
        // Group message
        msg.type = 'text';
    }
    
    if (editingMessageId) {
        // Edit message
        msg.type = 'edit';
        msg.metadata = { originalId: editingMessageId };
        msg.channel = getCurrentChannel();
        cancelEdit();
    }
    
    ws.send(JSON.stringify(msg));
    input.value = '';
    input.style.height = 'auto';
}

function getCurrentChannel() {
    if (currentChat.type === 'dm') {
        return getDMChannel(userID, currentChat.id);
    }
    return 'general';
}

function editMessage(messageId) {
    const container = document.getElementById('messagesContainer');
    const msgEl = container.querySelector(`[data-message-id="${messageId}"]`);
    if (!msgEl) return;
    
    const contentEl = msgEl.querySelector('.message-bubble');
    const content = contentEl.textContent;
    
    editingMessageId = messageId;
    const input = document.getElementById('messageInput');
    input.value = content;
    input.focus();
    input.placeholder = 'Editing message... (Press Esc to cancel)';
}

function cancelEdit() {
    editingMessageId = null;
    const input = document.getElementById('messageInput');
    input.placeholder = 'Type a message...';
}

function deleteMessage(messageId) {
    if (!ws) return;
    
    const msg = {
        type: 'delete',
        from: username,
        content: messageId,
        channel: getCurrentChannel()
    };
    
    if (currentChat.type === 'dm') {
        msg.toID = currentChat.id;
    }
    
    ws.send(JSON.stringify(msg));
}

function toggleReaction(messageId, reaction) {
    if (!ws) return;
    
    const msg = {
        type: 'reaction',
        from: username,
        content: reaction,
        metadata: { messageId: messageId },
        channel: getCurrentChannel()
    };
    
    if (currentChat.type === 'dm') {
        msg.toID = currentChat.id;
    }
    
    ws.send(JSON.stringify(msg));
}

function showReactionPicker(messageId) {
    toggleReaction(messageId, 'Like');
}

//=== File Upload ===//
function handleFileSelect(event) {
    const file = event.target.files[0];
    if (!file) return;
    
    const formData = new FormData();
    formData.append('file', file);
    
    fetch('/api/upload', {
        method: 'POST',
        body: formData
    })
    .then(res => res.json())
    .then(data => {
        const msg = {
            type: 'file',
            from: username,
            content: file.name,
            fileUrl: data.url,
            fileName: data.filename,
            fileType: file.type
        };
        
        if (currentChat.type === 'dm') {
            msg.toID = currentChat.id;
            msg.to = currentChat.name;
        }
        
        ws.send(JSON.stringify(msg));
    })
    .catch(err => {
        console.error('Upload error:', err);
    });
    
    event.target.value = '';
}

//=== Typing Indicator ===//
function sendTypingIndicator() {
    if (!ws) return;
    
    if (typingTimeout) clearTimeout(typingTimeout);
    
    const msg = {
        type: 'typing',
        from: username,
        content: 'typing'
    };
    
    if (currentChat.type === 'dm') {
        msg.toID = currentChat.id;
    }
    
    ws.send(JSON.stringify(msg));
    
    typingTimeout = setTimeout(() => {
        const msg = {
            type: 'typing',
            from: username,
            content: 'stopped'
        };
        
        if (currentChat.type === 'dm') {
            msg.toID = currentChat.id;
        }
        
        ws.send(JSON.stringify(msg));
    }, 3000);
}

let typingUsers = new Set();

function showTypingIndicator(userName, isTyping) {
    if (isTyping) {
        typingUsers.add(userName);
    } else {
        typingUsers.delete(userName);
    }
    
    const indicator = document.getElementById('typingIndicator');
    const text = document.getElementById('typingText');
    
    if (typingUsers.size > 0) {
        const users = Array.from(typingUsers).join(', ');
        text.textContent = `${users} ${typingUsers.size === 1 ? 'is' : 'are'} typing...`;
        indicator.classList.remove('hidden');
    } else {
        indicator.classList.add('hidden');
    }
}

//=== Message Display ===//
function displayMessage(msg) {
    const container = document.getElementById('messagesContainer');
    
    // Check if message already exists
    const existingMsg = container.querySelector(`[data-message-id="${msg.id}"]`);
    
    if (existingMsg) {
        // Update existing message
        const newMsg = createMessageElement(msg);
        existingMsg.replaceWith(newMsg);
    } else {
        // Add new message
        const messageEl = createMessageElement(msg);
        container.appendChild(messageEl);
        container.scrollTop = container.scrollHeight;
    }
}

//=== Message History ===//
function loadMessageHistory(channel) {
    fetch(`/api/history/${channel}`)
        .then(res => res.json())
        .then(msgs => {
            msgs.forEach(msg => {
                if (!msg.deleted) {
                    displayMessage(msg);
                }
            });
        })
        .catch(err => console.error('Failed to load history:', err));
}

//=== WebSocket Connection ===//
function connectWebSocket() {
    ws = new WebSocket(`ws://localhost:8080/ws`);
    
    ws.onopen = () => {
        console.log('Connected to server');
        
        // Send initial join message
        ws.send(JSON.stringify({
            type: 'status',
            from: username,
            content: 'online'
        }));
        
        // Load general chat history
        loadMessageHistory('general');
    };
    
    ws.onmessage = (event) => {
        const msg = JSON.parse(event.data);
        
        switch (msg.type) {
            case 'text':
            case 'file':
                // Check if message belongs to current conversation
                const isForCurrentChat = 
                    (currentChat.type === 'group' && !msg.toID) ||
                    (currentChat.type === 'dm' && (msg.toID === userID || msg.fromId === currentChat.id || (msg.toID === currentChat.id && msg.fromId === userID)));
                
                if (isForCurrentChat) {
                    displayMessage(msg);
                }
                break;
                
            case 'delete':
                const deletedEl = document.querySelector(`[data-message-id="${msg.id}"]`);
                if (deletedEl) {
                    const newMsg = createDeletedMessage(msg);
                    deletedEl.replaceWith(newMsg);
                }
                break;
                
            case 'edit':
                const editEl = document.querySelector(`[data-message-id="${msg.id}"]`);
                if (editEl) {
                    msg.type = 'text';
                    displayMessage(msg);
                }
                break;
                
            case 'typing':
                if (msg.from !== username) {
                    const isFromCurrentChat = 
                        (currentChat.type === 'group' && !msg.toID) ||
                        (currentChat.type === 'dm' && msg.fromId === currentChat.id);
                    
                    if (isFromCurrentChat) {
                        showTypingIndicator(msg.from, msg.content === 'typing');
                    }
                }
                break;
                
            case 'status':
                if (msg.content === 'online') {
                    addOrUpdateUser(msg.fromId, msg.from, 'online');
                } else {
                    removeUser(msg.fromId);
                }
                break;
                
            case 'reaction':
                const reactionEl = document.querySelector(`[data-message-id="${msg.id}"]`);
                if (reactionEl) {
                    // Reload or update reactions
                    displayMessage(msg);
                }
                break;
        }
    };
    
    ws.onclose = () => {
        console.log('Disconnected from server');
        setTimeout(connectWebSocket, 3000);
    };
    
    ws.onerror = (error) => {
        console.error('WebSocket error:', error);
    };
}

//=== Initialization ===//
function init() {
    // Username modal
    const modal = document.getElementById('usernameModal');
    const usernameInput = document.getElementById('usernameInput');
    const joinButton = document.getElementById('joinButton');
    const appContainer = document.getElementById('appContainer');
    
    joinButton.addEventListener('click', () => {
        username = usernameInput.value.trim();
        if (username) {
            userID = generateID();
            modal.style.display = 'none';
            appContainer.style.display = 'flex';
            connectWebSocket();
        }
    });
    
    usernameInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') joinButton.click();
    });
    
    // Message input
    const messageInput = document.getElementById('messageInput');
    const sendButton = document.getElementById('sendButton');
    
    messageInput.addEventListener('input', () => {
        messageInput.style.height = 'auto';
        messageInput.style.height = messageInput.scrollHeight + 'px';
        sendTypingIndicator();
    });
    
    messageInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            sendMessage();
        } else if (e.key === 'Escape') {
            cancelEdit();
        }
    });
    
    sendButton.addEventListener('click', sendMessage);
    
    // File upload
    const fileInput = document.getElementById('fileInput');
    const attachBtn = document.getElementById('attachBtn');
    attachBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', handleFileSelect);
    
    // General chat room
    const generalRoom = document.querySelector('.room-item[data-room="general"]');
    if (generalRoom) {
        generalRoom.addEventListener('click', openGeneralChat);
    }
}

// Start the app
document.addEventListener('DOMContentLoaded', init);
