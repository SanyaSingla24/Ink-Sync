# InkSync — Complete Project Architecture & Technical Walkthrough

**InkSync** is a real-time collaborative sketchboard, digital whiteboard, and multimedia communication platform. It combines a custom vector canvas engine, multiplayer cursor and stroke synchronization, peer-to-peer WebRTC video/audio conferencing, live screen sharing, in-room public and private chat, host-driven room access control, and generative AI diagram creation powered by Google Gemini.

---

## 1. High-Level Architecture & Data Flow

InkSync is built on a decoupled client-server architecture integrating REST APIs, WebSockets (Socket.io), and WebRTC Peer-to-Peer Mesh networks:

```mermaid
graph TD
    subgraph Client["Frontend Client (React 19 + Vite)"]
        UI["UI Components & Modals"]
        CanvasHook["useCanvas (HTML5 Canvas 2D Engine)"]
        SocketHook["useRoomSocket (State & Event Relay)"]
        WebRTCHook["useWebRTC (Media Streams & P2P Mesh)"]
        AuthContext["AuthContext (JWT State & Storage)"]
    end

    subgraph Server["Backend Server (Node.js + Express)"]
        HTTP["Express REST API"]
        SIO["Socket.io Server Hub"]
        AuthMW["Auth Middleware (JWT Verify)"]
        GeminiClient["Google Generative AI Client"]
    end

    subgraph DB["Database"]
        Mongo[("MongoDB (Mongoose)")]
    end

    subgraph External["External Services"]
        GeminiAPI["Google Gemini API"]
        STUN["Google STUN Servers"]
        Peers["Remote WebRTC Peers (Mesh)"]
    end

    %% Client - Server Connections
    AuthContext -->|REST /api/auth| HTTP
    UI -->|REST /api/rooms, /api/access| HTTP
    CanvasHook -->|Live strokes, completed ops| SocketHook
    SocketHook <-->|WebSocket Events| SIO
    WebRTCHook <-->|Signaling: offer / answer / ICE| SIO
    WebRTCHook <-->|STUN Binding| STUN
    WebRTCHook <===>|Direct Encrypted P2P Media Streams| Peers
    HTTP -->|CRUD Operations| Mongo
    SIO -->|Persist Board Ops & Messages| Mongo
    HTTP -->|POST /api/ai/generate| GeminiClient
    GeminiClient -->|SDK Requests| GeminiAPI
```

---

## 2. Complete Technology Stack

### Frontend (`/client`)
- **Core Framework**: React 19 (`react`, `react-dom`).
- **Build Tooling**: Vite 8 with `@vitejs/plugin-react` for instant HMR.
- **Routing**: `react-router-dom` v7 with client-side protected route guards.
- **Real-Time Client**: `socket.io-client` v4.
- **Networking**: Axios with request interceptors for automated JWT injection.
- **Iconography & Styling**: Tailwind CSS v3, Lucide React (`lucide-react`), Inter typography.
- **Date Handling**: `date-fns` for formatted relative timestamps.
- **Media & Device APIs**: WebRTC (`RTCPeerConnection`), `MediaStream`, `navigator.mediaDevices.getUserMedia`, `navigator.mediaDevices.getDisplayMedia`, HTML5 Canvas `captureStream`.

### Backend (`/server`)
- **Runtime Environment**: Node.js.
- **Web Framework**: Express v4 (`express`).
- **Real-Time Engine**: `socket.io` v4 with CORS authorization, in-memory state tracking, and room channels.
- **Database & ODM**: MongoDB with Mongoose v8 (`mongoose`).
- **Authentication**: `jsonwebtoken` (JWT), `bcryptjs` (salt rounds: 12).
- **Generative AI**: `@google/generative-ai` (official Google Gen AI Node.js SDK).
- **CORS & Environment**: `cors`, `dotenv`.
- **Development Tooling**: `nodemon`.

---

## 3. Subsystem Deep Dive & Implementation Logic

---

### A. Authentication & Session Management
- **Password Security**: Passwords are encrypted before persisting to MongoDB using a Mongoose pre-save hook with `bcrypt.hash(..., 12)`. The password attribute is configured with `select: false` to ensure hashes are never exposed in user queries.
- **JWT Authorization**: Upon login or registration, the server issues a signed JSON Web Token valid for 30 days. The token payload encodes the user's MongoDB `_id`.
- **Client Token Persistence & Injection**: The token is stored in `localStorage`. The Axios instance (`client/src/services/api.js`) uses an interceptor to automatically attach `Authorization: Bearer <token>` to all HTTP requests.
- **Route Protection**: The client-side `ProtectedRoute` component validates whether a user exists in `AuthContext`; unauthenticated requests are redirected to `/login`. On the backend, the `protect` middleware decodes and verifies the token, attaching the authenticated user model to `req.user`.

---

### B. Room Management & Knock/Approval Workflow
InkSync enforces strict room ownership and participant gating:

```mermaid
sequenceDiagram
    autonumber
    actor Guest as Participant
    participant Server as Socket.io & API
    actor Host as Room Owner

    Guest->>Server: join-room (Socket event with token)
    alt Guest is Not Owner and Not Approved
        Server->>Guest: room-join-error (status: "pending")
        Guest->>Server: POST /api/access/rooms/:roomId/request
        Server->>Host: emit("pending-requests", list)
        Host->>Server: emit("approve-access", { targetUserId })
        Server->>Server: Move user from pendingRequests to participants
        Server->>Guest: emit("access-approved")
        Guest->>Server: join-room (Re-connect)
        Server->>Guest: emit("room-joined", { participants, isLocked... })
    else Guest is Approved or Creator
        Server->>Guest: emit("room-joined", { participants, isLocked... })
    end
```

- **Room Code Generation**: Generates 5-character alphanumeric room codes prefixed with `INK-` (e.g., `INK-8A9K2`).
- **Access States**:
  - `owner`: Room creator with administrative privileges.
  - `editor`: Approved collaborator allowed to draw, chat, and participate in calls.
  - `pending`: User awaiting host review.
- **Access Flow**:
  1. An unapproved user attempting to join triggers an access request added to `room.pendingRequests`.
  2. The guest is shown a *"Waiting for approval"* waiting screen.
  3. The host receives a real-time notification badge on the Requests button.
  4. The host can approve or reject the user via socket or REST endpoints.
  5. When approved, an `access-approved` event fires to the guest client, which immediately re-joins and gains full room access without requiring a page reload.
- **Host Moderation**: The host can remove any participant via `remove-user`, immediately revoking room access, disconnecting their socket, and terminating their WebRTC feeds.

---

### C. Custom HTML5 2D Vector Canvas Engine
Implemented in `client/src/hooks/useCanvas.js`, `drawingUtils.js`, and `selectionUtils.js`.

#### 1. Infinite Canvas Camera & Coordinate Transformation
- **Camera State**: Stored as `{ x, y, zoom }`.
- **High-DPI / Retina Display**: Canvas width and height are scaled by `window.devicePixelRatio` while CSS dimensions remain 100%, preventing blurriness on Retina screens.
- **Matrix Transformations**:
  - Screen to World:
    $$\text{worldX} = \frac{\text{screenX} - \text{cam.x}}{\text{cam.zoom}}, \quad \text{worldY} = \frac{\text{screenY} - \text{cam.y}}{\text{cam.zoom}}$$
  - World to Screen:
    $$\text{screenX} = \text{worldX} \cdot \text{cam.zoom} + \text{cam.x}, \quad \text{screenY} = \text{worldY} \cdot \text{cam.zoom} + \text{cam.y}$$
- **Zooming & Panning**:
  - Mouse wheel zoom anchors directly to the mouse cursor position.
  - Panning can be activated with middle-click drag, the Hand tool (`H`), or by holding `Spacebar` while dragging.

#### 2. Vector Primitives & Tools
- **Pen**: Smooth freehand drawing utilizing midpoint quadratic bezier curves (`ctx.quadraticCurveTo`).
- **Eraser**: Uses `globalCompositeOperation = 'destination-out'` to erase strokes.
- **Line & Directional Arrow**: Vector paths with arrowheads calculated using $\text{atan2}(\Delta y, \Delta x)$.
- **Rectangle & Rounded Rectangle**: Computed with `ctx.arcTo`, clamping the corner radius to $\min(16, w/2, h/2)$.
- **Circle / Ellipse**: Generated via `ctx.ellipse`.
- **Triangle & Diamond**: 3-point and 4-point polygon paths.
- **Star**: 10-point star calculated with alternating outer and inner radii.
- **Fill Option**: Closed shapes can be filled with a translucent tint (`globalAlpha = 0.15`).
- **Sticky Notes**: Rendered with soft drop shadows, pastel backgrounds, and multiline word wrapping.
- **Text**: Inline text input placed at the clicked world coordinate.

#### 3. Selection, Transformations & Inverse-Rotation Hit Testing
- **Inverse Rotation Math**: When hit-testing an operation with a non-zero rotation angle $\theta$, the mouse coordinate is inverse-rotated around the shape center $(c_x, c_y)$ before collision testing:
  $$\begin{pmatrix} x' \\ y' \end{pmatrix} = \begin{pmatrix} \cos(-\theta) & -\sin(-\theta) \\ \sin(-\theta) & \cos(-\theta) \end{pmatrix} \begin{pmatrix} x - c_x \\ y - c_y \end{pmatrix} + \begin{pmatrix} c_x \\ c_y \end{pmatrix}$$
- **8-Point Resize Handles**: Top, Bottom, Left, Right, Top-Left, Top-Right, Bottom-Left, Bottom-Right.
  - Holding `Shift` preserves aspect ratio.
  - Holding `Alt` resizes symmetrically around the center.
- **Rotation Handle**: An offset handle above the shape enables $360^\circ$ rotation; holding `Shift` snaps rotation to $15^\circ$ increments ($\pi / 12$).
- **Marquee Dragging**: Dragging on empty canvas creates a bounding selection box that selects all intersecting items.
- **Layering & Locking**: Supports `Bring to Front`, `Send to Back`, and item `Lock` to prevent movement or deletion.
- **Clipboard & History**: Full Undo (`Ctrl+Z`), Redo (`Ctrl+Shift+Z` / `Ctrl+Y`), Copy (`Ctrl+C`), Paste (`Ctrl+V`), Duplicate (`Ctrl+D`), and Select All (`Ctrl+A`).

#### 4. Background Grids & Export/Import
- **4 Grid Modes**: `dots` (infinite dot matrix), `grid` (graph paper), `lines` (ruled notebook), and `blank`.
- **Image Export**: Dynamically computes the bounding box of all canvas elements (`computeBounds`), renders the operations onto an offscreen canvas over a solid white composite, and triggers a `.png` or `.jpg` download.
- **JSON Import / Export**: Serializes the full vector operation array to JSON, allowing boards to be backed up and restored.

---

### D. Multiplayer Synchronization & Presentation Locking
Implemented in `server/socket/index.js` and `client/src/hooks/useRoomSocket.js`.

- **Dual-Tier Stroke Sync**:
  1. **Live Strokes (`board:live`)**: Broadcast every $40\text{ms}$ while drawing for 60fps real-time preview across all participants without database persistence.
  2. **Committed Operations (`board:operation`)**: On pointer release, the completed operation is sent to the server, assigned a sequential order number (`sequence`), persisted in MongoDB, and broadcast to all room members.
- **Late-Join Catchup**: New participants emit `board:sync-request` to fetch all persisted operations from MongoDB in sequence order.
- **Live Cursors**: Pointer positions are broadcast at $50\text{ms}$ intervals with distinct user colors deterministically hashed from `userId`. A background interval cleans up stale cursors after 10 seconds of inactivity.
- **Canvas Lock (Presentation Mode)**: The host can lock the board (`board:lock-toggle`). When locked, the server rejects drawing, deleting, updating, or undoing operations from non-host users. Non-hosts receive a *"View Only"* banner and their drawing tools are disabled.

---

### E. Peer-to-Peer WebRTC Video & Audio Calling
Implemented in `client/src/hooks/useWebRTC.js`, `VideoPanel.jsx`, and `VideoTile.jsx`.

- **Mesh Topology**: Each user maintains an individual `RTCPeerConnection` with every other active caller in the room. Google STUN servers (`stun:stun.l.google.com:19302`) provide NAT/firewall traversal.
- **Virtual Camera Fallback**: If physical webcam access fails because another tab or application is using the hardware, InkSync automatically falls back to an animated virtual test camera stream generated via an offscreen HTML5 canvas (`captureStream(15)`).
- **Clean Camera Hardware Release**: Disabling video explicitly calls `track.stop()`, turning off the physical webcam hardware indicator LED and releasing the camera for other system apps.
- **Host Hard-Mute**: The host can enforce a hard-mute on any participant. The server records the user in `hardMutedUsers`, disables their microphone track, locks their unmute control, and displays a *"Muted by host"* notice until the host grants permission to unmute.
- **Call Banners**: When a participant starts a call, all other users in the room receive an `IncomingCallPrompt` banner with a ringing indicator and a one-click *"Join Call"* action.

---

### F. Live Screen Sharing
Implemented in `client/src/components/room/ScreenShareOverlay.jsx`.

- **Capture API**: Captures display media using `navigator.mediaDevices.getDisplayMedia({ video: { cursor: 'always' } })`.
- **Single-Sharer Enforcement**: The server restricts screen sharing to one active participant per room at a time.
- **Floating, Resizable Overlay**: The screen share is rendered inside a floating, draggable, and resizable window that hovers over the whiteboard. Participants can draw and interact with the canvas while viewing a shared screen.
- **Native Browser Event Handling**: Listens for the browser's native *"Stop sharing"* bar event (`screenTrack.onended`) to automatically remove tracks and notify the room.

---

### G. In-Room Chat & Direct Messaging
Implemented in `client/src/components/room/ChatPanel.jsx`, `server/models/Message.js`, and `messageController.js`.

- **Public & Private Channels**: Chat supports messages to **Everyone** or private 1-to-1 direct messages to a selected participant. Private messages are marked with a gold lock badge and are delivered only to the sender and recipient sockets.
- **Database Persistence**: Messages are saved in MongoDB and populated with sender details (`name`, `email`, `avatar`).
- **Host Moderation**: The room creator has the ability to delete any chat message, broadcasting `chat:deleted` in real time.

---

### H. AI Diagram Generator (Google Gemini)
Implemented in `server/routes/ai.js`, `client/src/services/aiService.js`, and `AIPromptBox.jsx`.

- **Prompt Engineering**: Uses structured system prompts directing Google Gemini to respond strictly in a valid JSON schema representing whiteboard vector primitives (`roundrect`, `rect`, `circle`, `diamond`, `triangle`, `arrow`, `line`, `text`, `sticky`).
- **Model Fallback Cascade**: If the primary Gemini model is unavailable, the server falls back through a priority list:
  1. `gemini-3.5-flash-lite`
  2. `gemini-2.5-flash`
  3. `gemini-3.8-flash`
- **Coordinate Normalization**: Normalizes coordinates, auto-centers text labels within corresponding shapes, and calculates appropriate contrast colors.
- **Viewport Centering**: The client centers the generated diagram at the current camera view $(x, y)$ coordinates.
- **Offline Procedural Fallback**: `client/src/utils/aiGenerator.js` provides a client-side procedural fallback that can generate flowcharts and mind maps locally if the backend AI service is unreachable.

---

### I. Built-In Layout Templates
Implemented in `client/src/utils/templates.js` and `TemplatesModal.jsx`.

- **Brainstorming**: 4 sticky notes arranged in quadrants for ideation.
- **Kanban Board**: 3 color-coded columns (**To Do**, **Doing**, **Done**) with column headers.
- **Process Flow**: Process flow with a Start block, Decision Diamond, and End block connected with directional arrows.

---

## 4. Database Schema Reference

```mermaid
erDiagram
    USER ||--o{ ROOM : owns
    USER ||--o{ MESSAGE : sends
    ROOM ||--o{ BOARD : contains
    ROOM ||--o{ MESSAGE : contains

    USER {
        ObjectId _id PK
        string name
        string email
        string password
        string avatar
        date createdAt
    }

    ROOM {
        ObjectId _id PK
        string roomId UK
        string name
        ObjectId owner FK
        array participants
        array pendingRequests
        date createdAt
        date updatedAt
    }

    BOARD {
        ObjectId _id PK
        string roomId UK
        number nextSequence
        array operations
        date updatedAt
    }

    MESSAGE {
        ObjectId _id PK
        string roomId
        ObjectId sender FK
        ObjectId recipient FK
        string message
        date timestamp
    }
```

---

## 5. Socket.io Event Reference

| Event Name | Direction | Payload | Description |
| :--- | :--- | :--- | :--- |
| `join-room` | Client $\rightarrow$ Server | `{ roomId, userId, userName, userAvatar, token }` | Request to enter room or verify approval |
| `room-joined` | Server $\rightarrow$ Client | `{ participants, isCreator, isLocked, videoUsers, hardMuted, screenShare }` | Initialization state payload for approved user |
| `room-join-error` | Server $\rightarrow$ Client | `{ message, status }` | Emitted when room is not found, token is invalid, or approval is required |
| `approve-access` | Client $\rightarrow$ Server | `{ roomId, targetUserId, targetUserName }` | Host approves a waiting user |
| `remove-user` | Client $\rightarrow$ Server | `{ roomId, targetUserId }` | Host kicks a user from the room |
| `board:operation` | Bidirectional | Complete operation object | Persisted vector shape / drawing stroke |
| `board:live` | Bidirectional | Ephemeral drawing operation | Real-time in-progress stroke preview (ephemeral) |
| `board:update` | Bidirectional | Modified operation | Updates after move, resize, or rotation |
| `board:delete` | Bidirectional | `{ roomId, ids: string[] }` | Deletes operations from board |
| `board:undo` | Bidirectional | `{ roomId, operationId }` | Removes last operation |
| `board:lock-toggle`| Bidirectional | `{ roomId, isLocked: boolean }` | Host toggles view-only mode for participants |
| `cursor:move` | Bidirectional | `{ roomId, x, y }` | Multi-cursor tracking |
| `chat:send` | Client $\rightarrow$ Server | `{ roomId, userId, message, recipientId }` | Sends public or direct chat message |
| `chat:delete` | Bidirectional | `{ roomId, messageId }` | Host deletes a chat message |
| `video:start-call` | Client $\rightarrow$ Server | `{ roomId, initiatorId, initiatorName }` | Triggers incoming call prompt to peers |
| `video:join` / `leave`| Bidirectional | `{ roomId, userId, userName, micOn, camOn }` | Manages presence in video call |
| `video:hard-mute` | Bidirectional | `{ roomId, targetUserId }` | Host hard-mutes a participant |
| `video:screen-share-start` / `stop` | Bidirectional | `{ roomId, userId, userName }` | Controls active screen sharing stream |
| `webrtc:offer` / `answer` / `ice-candidate` | Bidirectional | SDP Offer/Answer/Candidate with `targetUserId` | WebRTC P2P signaling relay |

---

## 6. Project Directory Map

```
ink-sync/
├── client/
│   ├── public/                    # Favicon and static assets
│   ├── src/
│   │   ├── assets/                # Logos and hero illustration
│   │   ├── components/
│   │   │   ├── canvas/
│   │   │   │   ├── AIPromptBox.jsx    # Gemini diagram prompt modal
│   │   │   │   ├── CanvasControls.jsx # Zoom, grid switch, and export controls
│   │   │   │   ├── ContextMenu.jsx    # Right-click canvas menu
│   │   │   │   ├── Toolbar.jsx        # Drawing tools, palette, and actions
│   │   │   │   └── Whiteboard.jsx     # Main canvas component & keyboard listener
│   │   │   ├── common/
│   │   │   │   ├── Button.jsx         # Reusable button component
│   │   │   │   └── Navbar.jsx         # Global top navigation bar
│   │   │   └── room/
│   │   │       ├── ChatPanel.jsx            # Public & private room chat
│   │   │       ├── ExportMenu.jsx           # PNG/JPG/JSON export and JSON import menu
│   │   │       ├── IncomingCallPrompt.jsx   # Video call invitation alert
│   │   │       ├── ParticipantsPanel.jsx    # Online participants list & kick action
│   │   │       ├── PendingRequestsPanel.jsx # Host access approval/rejection panel
│   │   │       ├── RoomCard.jsx             # Dashboard room cards
│   │   │       ├── ScreenShareOverlay.jsx   # Floating resizable screen share window
│   │   │       ├── TemplatesModal.jsx       # Layout templates selector
│   │   │       ├── VideoPanel.jsx           # Video call side panel & media settings
│   │   │       └── VideoTile.jsx            # Video stream tile with fallback avatar
│   │   ├── context/
│   │   │   └── AuthContext.jsx    # Global authentication state & JWT persistence
│   │   ├── hooks/
│   │   │   ├── useCanvas.js       # Core 2D canvas engine, transforms, & history
│   │   │   ├── useRoomSocket.js   # Socket.io connection, room events, & sync
│   │   │   └── useWebRTC.js       # WebRTC peer mesh, media streams, & screen share
│   │   ├── pages/
│   │   │   ├── Dashboard.jsx      # Room overview, room creation, & join inputs
│   │   │   ├── Home.jsx           # Marketing landing page
│   │   │   ├── Login.jsx          # Login view
│   │   │   ├── Register.jsx       # Registration view
│   │   │   └── Room.jsx           # Primary collaborative workspace page
│   │   ├── services/
│   │   │   ├── accessService.js   # REST API client for access requests & approvals
│   │   │   ├── aiService.js       # REST API client for AI diagram generation
│   │   │   ├── api.js             # Base Axios instance with auth interceptor
│   │   │   ├── roomService.js     # REST API client for room CRUD
│   │   │   └── socket.js          # Socket.io client singleton
│   │   ├── utils/
│   │   │   ├── aiGenerator.js     # Procedural offline diagram generator fallback
│   │   │   ├── canvasUtils.js     # Bounding box calculations & image exporter
│   │   │   ├── drawingUtils.js    # Canvas 2D path rendering & hit testing
│   │   │   ├── selectionUtils.js  # Resize handles, rotation, & marquee logic
│   │   │   └── templates.js       # Predefined layout coordinates
│   │   ├── App.jsx                # Router config & protected route wrapper
│   │   ├── index.css              # Tailwind base & custom scrollbar styles
│   │   └── main.jsx               # React entry point
│   ├── package.json
│   ├── tailwind.config.js
│   └── vite.config.js             # Dev server & reverse proxy configurations
│
└── server/
    ├── controllers/
    │   ├── accessController.js    # Access requests, approvals, and removals
    │   ├── authController.js      # User registration, login, and profile fetching
    │   ├── boardController.js     # Board operations retrieval and manual saving
    │   ├── messageController.js   # Chat history retrieval
    │   └── roomController.js      # Room creation, listing, joining, and deletion
    ├── middleware/
    │   └── auth.js                # JWT verification middleware
    ├── models/
    │   ├── Board.js               # Whiteboard operations schema & sequence counter
    │   ├── Message.js             # Chat messages schema
    │   ├── Room.js                # Room schema with roles & pending requests
    │   └── User.js                # User schema with bcrypt password hashing
    ├── routes/
    │   ├── access.js              # Access control routes
    │   ├── ai.js                  # Google Gemini AI generation routes
    │   ├── auth.js                # Authentication routes
    │   ├── boards.js              # Board routes
    │   ├── messages.js            # Message history routes
    │   └── rooms.js               # Room routes
    ├── socket/
    │   └── index.js               # Complete real-time Socket.io handler
    ├── cleanup.js                 # Dev utility script to purge test rooms/boards
    ├── package.json
    └── server.js                  # Express and Socket.io server entry point
```

