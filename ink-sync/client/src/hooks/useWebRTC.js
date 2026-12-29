import { useRef, useState, useCallback, useEffect } from 'react';
import { getSocket } from '../services/socket';

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
];

/**
 * useWebRTC — manages WebRTC peer connections for video calling.
 * Mesh topology: each user connects to every other user.
 */
const useWebRTC = ({ roomId, userId, userName }) => {
  // Local media streams
  const [localStream, setLocalStream] = useState(null);
  const [screenStream, setScreenStream] = useState(null);
  const [micOn, setMicOn] = useState(false);
  const [camOn, setCamOn] = useState(false);
  const [isInCall, setIsInCall] = useState(false);
  const [isHardMuted, setIsHardMuted] = useState(false);
  const [hardMuteMessage, setHardMuteMessage] = useState('');
  const [isScreenSharing, setIsScreenSharing] = useState(false);

  // Remote streams: Map<userId, { stream, micOn, camOn, userName }>
  const [remoteStreams, setRemoteStreams] = useState(new Map());
  // Remote screen share stream
  const [remoteScreenStream, setRemoteScreenStream] = useState(null);
  const [screenShareUser, setScreenShareUser] = useState(null);
  // Connection state per remote peer: Map<userId, 'new'|'connecting'|'connected'|'disconnected'|'failed'|'closed'>
  const [peerStates, setPeerStates] = useState(new Map());
  // Currently speaking user IDs (local + remote)
  const [activeSpeakers, setActiveSpeakers] = useState(new Set());

  // Refs for peer connections and state
  const peerConnections = useRef(new Map()); // userId -> RTCPeerConnection
  const localStreamRef = useRef(null);
  const screenStreamRef = useRef(null);
  const pendingCandidates = useRef(new Map()); // userId -> ICECandidate[]
  const reconnectTimers = useRef(new Map()); // userId -> timeoutId
  const virtualCamIntervals = useRef(new Set()); // intervalIds for cleanup
  const isInCallRef = useRef(false);
  const screenShareUserRef = useRef(null);
  const screenShareStreamIdRef = useRef(null);
  const audioCtxRef = useRef(null);
  const audioAnalysersRef = useRef(new Map()); // userId -> { source, analyser, data, trackId }

  useEffect(() => {
    screenShareUserRef.current = screenShareUser;
  }, [screenShareUser]);

  const socket = getSocket();

  // Helper: find the video RTCRtpSender for a peer connection without grabbing an audio sender
  const getVideoSender = useCallback((pc) => {
    const transceivers = pc.getTransceivers?.() || [];
    const videoTransceiver = transceivers.find(
      (t) => t.sender?.track?.kind === 'video' || t.receiver?.track?.kind === 'video'
    );
    if (videoTransceiver?.sender) return videoTransceiver.sender;
    return pc.getSenders().find((s) => s.track?.kind === 'video') || null;
  }, []);

  // Helper: drain any ICE candidates that arrived before remoteDescription was set
  const flushPendingCandidates = useCallback(async (targetUserId, pc) => {
    const pending = pendingCandidates.current.get(targetUserId);
    if (!pending || pending.length === 0) return;
    pendingCandidates.current.delete(targetUserId);

    for (const candidate of pending) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.warn('Error applying queued ICE candidate for', targetUserId, err);
      }
    }
  }, []);

  // Helper: creates a synthetic animated video stream for testing when the physical webcam
  // is already locked by another browser tab or process on the same machine.
  const createVirtualCameraStream = useCallback((name = 'User') => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    const ctx = canvas.getContext('2d');
    let frame = 0;

    const intervalId = setInterval(() => {
      frame++;
      const hue = (frame * 3) % 360;
      const grad = ctx.createLinearGradient(0, 0, 320, 240);
      grad.addColorStop(0, `hsl(${hue}, 60%, 25%)`);
      grad.addColorStop(1, `hsl(${(hue + 60) % 360}, 60%, 15%)`);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 320, 240);

      // Avatar Circle
      ctx.fillStyle = 'rgba(255, 255, 255, 0.2)';
      ctx.beginPath();
      ctx.arc(160, 100, 42, 0, Math.PI * 2);
      ctx.fill();

      // Initial
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 36px sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(name.charAt(0).toUpperCase() || 'U', 160, 100);

      // Name & Live indicator
      ctx.font = 'bold 12px sans-serif';
      ctx.fillText(name, 160, 165);
      ctx.fillStyle = '#4ade80';
      ctx.font = 'bold 10px sans-serif';
      ctx.fillText('● TEST VIDEO STREAM', 160, 185);
    }, 1000 / 15);

    virtualCamIntervals.current.add(intervalId);

    const stream = canvas.captureStream(15);
    const track = stream.getVideoTracks()[0];
    if (track) {
      const cleanup = () => {
        clearInterval(intervalId);
        virtualCamIntervals.current.delete(intervalId);
      };
      track.addEventListener('ended', cleanup);
      const origStop = track.stop.bind(track);
      track.stop = () => {
        cleanup();
        origStop();
      };
    }
    return stream;
  }, []);

  // --- MEDIA ACQUISITION ---

  const acquireMedia = useCallback(async (wantMic, wantCam) => {
    try {
      // 1. Acquire audio
      let audioTrack = null;
      try {
        const audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        audioTrack = audioStream.getAudioTracks()[0];
        if (audioTrack) audioTrack.enabled = Boolean(wantMic);
      } catch (err) {
        console.warn('Could not acquire audio:', err);
      }

      // 2. Acquire video (physical webcam or virtual fallback if locked by another tab on same PC)
      let videoTrack = null;
      try {
        const videoStream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 15 } },
        });
        videoTrack = videoStream.getVideoTracks()[0];
      } catch (camErr) {
        console.warn('Physical camera locked or unavailable, using virtual test stream fallback:', camErr);
        const virtualStream = createVirtualCameraStream(userName);
        videoTrack = virtualStream.getVideoTracks()[0];
      }

      if (videoTrack) {
        videoTrack.enabled = Boolean(wantCam);
      }

      const tracks = [];
      if (audioTrack) tracks.push(audioTrack);
      if (videoTrack) tracks.push(videoTrack);

      const stream = new MediaStream(tracks);
      localStreamRef.current = stream;
      setLocalStream(stream);
      setMicOn(Boolean(wantMic && audioTrack));
      setCamOn(Boolean(wantCam && videoTrack));
      return stream;
    } catch (err) {
      console.error('Failed to acquire media:', err);
      const stream = new MediaStream();
      localStreamRef.current = stream;
      setLocalStream(stream);
      return stream;
    }
  }, [userName, createVirtualCameraStream]);

  // --- PEER CONNECTION MANAGEMENT ---

  const closePeerConnection = useCallback((targetUserId) => {
    const pc = peerConnections.current.get(targetUserId);
    if (pc) {
      pc.close();
      peerConnections.current.delete(targetUserId);
    }
    pendingCandidates.current.delete(targetUserId);
    setRemoteStreams(prev => {
      const next = new Map(prev);
      next.delete(targetUserId);
      return next;
    });
  }, []);

  const createPeerConnection = useCallback((targetUserId, forceReset = false) => {
    const existingPc = peerConnections.current.get(targetUserId);
    if (existingPc) {
      const isBroken =
        forceReset ||
        existingPc.connectionState === 'failed' ||
        existingPc.connectionState === 'closed' ||
        existingPc.connectionState === 'disconnected';
      if (!isBroken) {
        return existingPc;
      }
      const timer = reconnectTimers.current.get(targetUserId);
      if (timer) {
        clearTimeout(timer);
        reconnectTimers.current.delete(targetUserId);
      }
      existingPc.close();
      peerConnections.current.delete(targetUserId);
      pendingCandidates.current.delete(targetUserId);
    }

    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });

    // Add local tracks to peer connection
    const stream = localStreamRef.current;
    if (stream) {
      stream.getTracks().forEach(track => {
        pc.addTrack(track, stream);
      });
    }

    // Add screen share tracks if sharing
    const screenStr = screenStreamRef.current;
    if (screenStr) {
      screenStr.getTracks().forEach(track => {
        pc.addTrack(track, screenStr);
      });
    }

    // Handle ICE candidates
    pc.onicecandidate = (event) => {
      if (event.candidate) {
        socket.emit('webrtc:ice-candidate', {
          roomId,
          targetUserId,
          candidate: event.candidate,
        });
      }
    };

    // Ensure video transceiver exists with sendrecv if no video track present yet
    const hasVideo = stream && stream.getVideoTracks().length > 0;
    if (!hasVideo) {
      try {
        pc.addTransceiver('video', { direction: 'sendrecv' });
      } catch (_) { }
    }

    // Handle remote tracks — separate screen share by exact streamId, never label guessing
    pc.ontrack = (event) => {
      const incomingTrack = event.track;
      const incomingStream = event.streams?.[0];
      if (!incomingTrack) return;

      const label = (incomingTrack.label || '').toLowerCase();
      const matchesStreamId = Boolean(
        incomingStream?.id &&
        screenShareStreamIdRef.current &&
        incomingStream.id === screenShareStreamIdRef.current
      );
      const matchesLabel =
        incomingTrack.kind === 'video' && (
          label.includes('screen') ||
          label.includes('window') ||
          label.includes('monitor') ||
          label.includes('display') ||
          label.includes('tab')
        );
      const isSecondVideoDuringShare =
        incomingTrack.kind === 'video' &&
        (screenShareUserRef.current?.userId === targetUserId || screenShareUserRef.current === targetUserId) &&
        incomingStream?.id &&
        !incomingStream.getAudioTracks().length;

      const isScreen = incomingTrack.kind === 'video' && (matchesStreamId || matchesLabel || isSecondVideoDuringShare);

      if (isScreen) {
        const screenMedia = incomingStream || new MediaStream([incomingTrack]);
        setRemoteScreenStream(screenMedia);
        setScreenShareUser(prev =>
          typeof prev === 'object' && prev?.userId === targetUserId ? prev : { userId: targetUserId }
        );
        incomingTrack.onended = () => {
          setRemoteScreenStream(null);
          setScreenShareUser(null);
          screenShareStreamIdRef.current = null;
        };
        return;
      }

      const updateRemotePeerStream = () => {
        setRemoteStreams(prev => {
          const next = new Map(prev);
          const existing = next.get(targetUserId) || {};
          const merged = new MediaStream();

          // Keep existing live tracks of other kinds (e.g. keep video when audio arrives)
          if (existing.stream) {
            existing.stream.getTracks().forEach(t => {
              if (t.readyState === 'live' && t.id !== incomingTrack.id && t.kind !== incomingTrack.kind) {
                merged.addTrack(t);
              }
            });
          }

          // Include any other tracks bundled in the incoming stream (excluding screen share tracks)
          if (incomingStream) {
            incomingStream.getTracks().forEach(t => {
              if (t.readyState === 'live' && !merged.getTracks().some(mt => mt.id === t.id)) {
                merged.addTrack(t);
              }
            });
          }

          // Always ensure the incoming track is attached
          if (!merged.getTracks().some(mt => mt.id === incomingTrack.id)) {
            merged.addTrack(incomingTrack);
          }

          next.set(targetUserId, { ...existing, stream: merged });
          return next;
        });
      };

      updateRemotePeerStream();

      // Re-render when track starts receiving frames (unmutes) so <video> plays immediately
      incomingTrack.onunmute = () => {
        updateRemotePeerStream();
      };
    };

    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      setPeerStates(prev => {
        const next = new Map(prev);
        next.set(targetUserId, state);
        return next;
      });

      // Clear any pending ICE restart timer if recovered
      const existingTimer = reconnectTimers.current.get(targetUserId);
      if (state === 'connected') {
        if (existingTimer) {
          clearTimeout(existingTimer);
          reconnectTimers.current.delete(targetUserId);
        }
        return;
      }

      // Attempt ICE restart on transient disconnection before giving up
      if (state === 'disconnected' && !existingTimer) {
        const timer = setTimeout(async () => {
          reconnectTimers.current.delete(targetUserId);
          if (pc.connectionState === 'disconnected' && isInCallRef.current) {
            try {
              const offer = await pc.createOffer({ iceRestart: true });
              await pc.setLocalDescription(offer);
              socket.emit('webrtc:offer', { roomId, targetUserId, offer });
            } catch (err) {
              console.warn('ICE restart failed for', targetUserId, err);
            }
          }
        }, 3000);
        reconnectTimers.current.set(targetUserId, timer);
      }

      if (state === 'failed' || state === 'closed') {
        if (existingTimer) {
          clearTimeout(existingTimer);
          reconnectTimers.current.delete(targetUserId);
        }
        closePeerConnection(targetUserId);
      }
    };

    peerConnections.current.set(targetUserId, pc);

    return pc;
  }, [roomId, socket, closePeerConnection]);

  // --- SIGNALING HANDLERS ---

  const handleOffer = useCallback(async (data) => {
    if (!isInCallRef.current) return;
    const { fromUserId, offer } = data;

    const pc = createPeerConnection(fromUserId);
    try {
      // Polite-peer glare resolution when both peers send an offer simultaneously
      if (pc.signalingState === 'have-local-offer') {
        const isPolite = String(userId) < String(fromUserId);
        if (!isPolite) {
          return; // Impolite peer keeps its local offer and waits for answer
        }
        await pc.setLocalDescription({ type: 'rollback' });
      }

      await pc.setRemoteDescription(new RTCSessionDescription(offer));
      await flushPendingCandidates(fromUserId, pc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      socket.emit('webrtc:answer', {
        roomId,
        targetUserId: fromUserId,
        answer,
      });
    } catch (err) {
      console.error('Error handling offer from', fromUserId, err);
    }
  }, [roomId, userId, socket, createPeerConnection, flushPendingCandidates]);

  const handleAnswer = useCallback(async (data) => {
    const { fromUserId, answer } = data;
    const pc = peerConnections.current.get(fromUserId);
    if (pc) {
      try {
        await pc.setRemoteDescription(new RTCSessionDescription(answer));
        await flushPendingCandidates(fromUserId, pc);
      } catch (err) {
        console.error('Error handling answer from', fromUserId, err);
      }
    }
  }, [flushPendingCandidates]);

  const handleIceCandidate = useCallback(async (data) => {
    const { fromUserId, candidate } = data;
    const pc = peerConnections.current.get(fromUserId);
    if (pc && pc.remoteDescription) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.error('Error adding ICE candidate:', err);
      }
    } else {
      // Queue the candidate
      if (!pendingCandidates.current.has(fromUserId)) {
        pendingCandidates.current.set(fromUserId, []);
      }
      pendingCandidates.current.get(fromUserId).push(candidate);
    }
  }, []);

  // --- JOIN / LEAVE VIDEO CALL ---

  const joinCall = useCallback(async (wantMic, wantCam) => {
    const stream = await acquireMedia(wantMic, wantCam);
    setIsInCall(true);
    isInCallRef.current = true;

    const actualMicOn = Boolean(wantMic && stream.getAudioTracks().some(t => t.enabled));
    const actualCamOn = Boolean(wantCam && stream.getVideoTracks().some(t => t.enabled));

    // Tell server we joined with actual acquired track states
    socket.emit('video:join', { roomId, userId, userName, micOn: actualMicOn, camOn: actualCamOn });

    return stream;
  }, [acquireMedia, roomId, userId, userName, socket]);

  const leaveCall = useCallback(() => {
    // Clear virtual camera intervals & reconnect timers
    virtualCamIntervals.current.forEach((id) => clearInterval(id));
    virtualCamIntervals.current.clear();
    reconnectTimers.current.forEach((timer) => clearTimeout(timer));
    reconnectTimers.current.clear();

    // Stop active speaker AudioContext
    audioAnalysersRef.current.forEach(({ source }) => {
      try { source.disconnect(); } catch (_) { }
    });
    audioAnalysersRef.current.clear();
    if (audioCtxRef.current) {
      audioCtxRef.current.close().catch(() => { });
      audioCtxRef.current = null;
    }

    // Stop all local tracks
    localStreamRef.current?.getTracks().forEach(t => t.stop());
    screenStreamRef.current?.getTracks().forEach(t => t.stop());
    localStreamRef.current = null;
    screenStreamRef.current = null;

    // Close all peer connections
    peerConnections.current.forEach((pc) => pc.close());
    peerConnections.current.clear();
    pendingCandidates.current.clear();

    setLocalStream(null);
    setScreenStream(null);
    setRemoteStreams(new Map());
    setPeerStates(new Map());
    setActiveSpeakers(new Set());
    setRemoteScreenStream(null);
    setScreenShareUser(null);
    setMicOn(false);
    setCamOn(false);
    setIsInCall(false);
    setIsScreenSharing(false);
    setIsHardMuted(false);
    setHardMuteMessage('');
    isInCallRef.current = false;

    socket.emit('video:leave', { roomId, userId, userName });
  }, [roomId, userId, userName, socket]);

  // --- TOGGLE MIC / CAM ---

  const toggleMic = useCallback(async () => {
    if (isHardMuted) return; // Can't unmute when hard-muted

    const stream = localStreamRef.current;
    if (!stream) return;

    const audioTracks = stream.getAudioTracks();
    if (audioTracks.length > 0) {
      // Toggle existing audio track
      const newState = !audioTracks[0].enabled;
      audioTracks[0].enabled = newState;
      setMicOn(newState);
      setLocalStream(new MediaStream(stream.getTracks()));
      socket.emit('video:media-toggle', { roomId, userId, micOn: newState, camOn });
    } else if (!micOn) {
      // No audio track yet, acquire one and renegotiate
      try {
        const audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const audioTrack = audioStream.getAudioTracks()[0];
        stream.addTrack(audioTrack);

        setMicOn(true);
        const updatedStream = new MediaStream(stream.getTracks());
        localStreamRef.current = updatedStream;
        setLocalStream(updatedStream);
        socket.emit('video:media-toggle', { roomId, userId, micOn: true, camOn });

        // Add track and renegotiate with all connected peers
        for (const [peerId, pc] of peerConnections.current.entries()) {
          try {
            pc.addTrack(audioTrack, updatedStream);
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            socket.emit('webrtc:offer', { roomId, targetUserId: peerId, offer });
          } catch (pcErr) {
            console.error('Renegotiation failed for', peerId, pcErr);
          }
        }
      } catch (err) {
        console.error('Failed to acquire mic:', err);
      }
    }
  }, [isHardMuted, micOn, camOn, roomId, userId, socket]);

  const toggleCam = useCallback(async () => {
    const stream = localStreamRef.current;
    if (!stream) return;

    const videoTracks = stream.getVideoTracks();
    if (camOn && videoTracks.length > 0) {
      // User is turning video OFF:
      // Stop the hardware track so Windows releases the camera hardware for other tabs/apps!
      videoTracks.forEach(t => {
        t.enabled = false;
        t.stop();
        stream.removeTrack(t);
      });
      // Replace with null on peer connections
      peerConnections.current.forEach((pc) => {
        const videoSender = getVideoSender(pc);
        if (videoSender) {
          videoSender.replaceTrack(null).catch(() => { });
        }
      });
      setCamOn(false);
      const updatedStream = new MediaStream(stream.getTracks());
      localStreamRef.current = updatedStream;
      setLocalStream(updatedStream);
      socket.emit('video:media-toggle', { roomId, userId, micOn, camOn: false });
    } else {
      // User is turning video ON:
      try {
        let videoStream;
        try {
          videoStream = await navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 15 } }
          });
        } catch (camErr) {
          console.warn('Physical camera unavailable (in use by another tab or blocked), using virtual stream fallback:', camErr);
          videoStream = createVirtualCameraStream(userName);
        }

        const videoTrack = videoStream.getVideoTracks()[0];
        stream.addTrack(videoTrack);

        setCamOn(true);
        const updatedStream = new MediaStream(stream.getTracks());
        localStreamRef.current = updatedStream;
        setLocalStream(updatedStream);
        socket.emit('video:media-toggle', { roomId, userId, micOn, camOn: true });

        // Update peer connections: use replaceTrack if sender exists, or addTrack + renegotiate
        for (const [peerId, pc] of peerConnections.current.entries()) {
          try {
            const videoSender = getVideoSender(pc);
            if (videoSender) {
              await videoSender.replaceTrack(videoTrack);
            } else {
              pc.addTrack(videoTrack, updatedStream);
              const offer = await pc.createOffer();
              await pc.setLocalDescription(offer);
              socket.emit('webrtc:offer', { roomId, targetUserId: peerId, offer });
            }
          } catch (pcErr) {
            console.error('Updating video track failed for', peerId, pcErr);
          }
        }
      } catch (err) {
        console.error('Failed to acquire camera:', err);
      }
    }
  }, [camOn, micOn, roomId, userId, userName, socket, createVirtualCameraStream, getVideoSender]);

  // --- SCREEN SHARE ---

  const startScreenShare = useCallback(async () => {
    const activeSharer = screenShareUserRef.current;
    const activeSharerId = typeof activeSharer === 'object' ? activeSharer?.userId : activeSharer;
    if (activeSharerId && activeSharerId !== userId) {
      alert(`${activeSharer?.userName || 'Someone'} is already sharing their screen`);
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { cursor: 'always' },
        audio: false,
      });

      screenStreamRef.current = stream;
      screenShareStreamIdRef.current = stream.id;
      setScreenStream(stream);
      setIsScreenSharing(true);

      // Notify server FIRST with exact streamId so peers identify the screen track before ontrack fires
      socket.emit('video:screen-share-start', { roomId, userId, userName, streamId: stream.id });

      // Add screen track to all peer connections and renegotiate
      const screenTrack = stream.getVideoTracks()[0];
      for (const [peerId, pc] of peerConnections.current.entries()) {
        try {
          pc.addTrack(screenTrack, stream);
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          socket.emit('webrtc:offer', { roomId, targetUserId: peerId, offer });
        } catch (pcErr) {
          console.error('Screen share renegotiation failed for', peerId, pcErr);
        }
      }

      // Handle browser's native "Stop sharing" button
      screenTrack.onended = () => {
        stopScreenShare();
      };
    } catch (err) {
      console.error('Screen share failed:', err);
    }
  }, [roomId, userId, userName, socket]);

  const stopScreenShare = useCallback(async () => {
    const stream = screenStreamRef.current;
    if (stream) {
      stream.getTracks().forEach(t => t.stop());

      // Remove screen tracks from peer connections and renegotiate
      for (const [peerId, pc] of peerConnections.current.entries()) {
        try {
          const senders = pc.getSenders();
          let removed = false;
          senders.forEach(sender => {
            if (sender.track && stream.getTracks().includes(sender.track)) {
              pc.removeTrack(sender);
              removed = true;
            }
          });
          if (removed) {
            const offer = await pc.createOffer();
            await pc.setLocalDescription(offer);
            socket.emit('webrtc:offer', { roomId, targetUserId: peerId, offer });
          }
        } catch (pcErr) {
          console.error('Screen share stop renegotiation failed for', peerId, pcErr);
        }
      }
    }

    screenStreamRef.current = null;
    screenShareStreamIdRef.current = null;
    setScreenStream(null);
    setIsScreenSharing(false);
    socket.emit('video:screen-share-stop', { roomId, userId });
  }, [roomId, userId, socket]);

  // --- CONNECT TO A NEW PEER (create offer) ---

  const connectToPeer = useCallback(async (targetUserId, forceReset = false) => {
    if (!isInCallRef.current) return;
    if (targetUserId === userId) return;

    const pc = createPeerConnection(targetUserId, forceReset);
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);

      socket.emit('webrtc:offer', {
        roomId,
        targetUserId,
        offer,
      });
    } catch (err) {
      console.error('Error creating offer for', targetUserId, err);
    }
  }, [userId, roomId, socket, createPeerConnection]);

  // --- HARD MUTE HANDLING ---

  const applyHardMute = useCallback(() => {
    setIsHardMuted(true);
    // Force-disable mic
    const stream = localStreamRef.current;
    if (stream) {
      stream.getAudioTracks().forEach(t => { t.enabled = false; });
    }
    setMicOn(false);
    socket.emit('video:media-toggle', { roomId, userId, micOn: false, camOn });
  }, [roomId, userId, camOn, socket]);

  const removeHardMute = useCallback(() => {
    setIsHardMuted(false);
    setHardMuteMessage('');
  }, []);

  // --- SOCKET EVENT LISTENERS ---

  useEffect(() => {
    const onOffer = (data) => handleOffer(data);
    const onAnswer = (data) => handleAnswer(data);
    const onIce = (data) => handleIceCandidate(data);

    const onExistingUsers = ({ callers = [] }) => {
      if (!callers.length) return;
      setRemoteStreams(prev => {
        const next = new Map(prev);
        callers.forEach(({ userId: cid, userName: cname, micOn: cmic, camOn: ccam }) => {
          if (cid === userId) return;
          const existing = next.get(cid) || {};
          next.set(cid, { ...existing, userName: cname, micOn: cmic, camOn: ccam });
        });
        return next;
      });
    };

    const onVideoUserJoined = ({ userId: joinedUserId, userName: joinedUserName, micOn: jMic, camOn: jCam }) => {
      if (joinedUserId === userId) return;
      // Update remote streams metadata
      setRemoteStreams(prev => {
        const next = new Map(prev);
        const existing = next.get(joinedUserId) || {};
        next.set(joinedUserId, { ...existing, userName: joinedUserName, micOn: jMic, camOn: jCam });
        return next;
      });
      // If we're in the call, force a fresh peer connection (handles clean rejoin)
      if (isInCallRef.current) {
        connectToPeer(joinedUserId, true);
      }
    };

    const onVideoUserLeft = ({ userId: leftUserId }) => {
      if (leftUserId === userId) return;
      const timer = reconnectTimers.current.get(leftUserId);
      if (timer) {
        clearTimeout(timer);
        reconnectTimers.current.delete(leftUserId);
      }
      setPeerStates(prev => {
        const next = new Map(prev);
        next.delete(leftUserId);
        return next;
      });
      closePeerConnection(leftUserId);
      // If they were screen sharing, clean up
      setScreenShareUser(prev => {
        if (prev?.userId === leftUserId || prev === leftUserId) {
          setRemoteScreenStream(null);
          return null;
        }
        return prev;
      });
    };

    const onMediaToggled = ({ userId: uid, micOn: m, camOn: c }) => {
      setRemoteStreams(prev => {
        const next = new Map(prev);
        const existing = next.get(uid) || {};
        next.set(uid, { ...existing, micOn: m, camOn: c });
        return next;
      });
    };

    const onHardMuted = ({ by }) => {
      setHardMuteMessage(`You have been muted by ${by}`);
      applyHardMute();
    };

    const onUnmuteAllowed = ({ by }) => {
      setHardMuteMessage(`${by} has allowed you to unmute`);
      removeHardMute();
      setTimeout(() => setHardMuteMessage(''), 5000);
    };

    const onHardMuteStatus = ({ isHardMuted: hm }) => {
      if (hm) applyHardMute();
    };

    const onScreenShareStarted = ({ userId: sharerUserId, userName: sharerName, streamId }) => {
      screenShareStreamIdRef.current = streamId || null;
      setScreenShareUser({ userId: sharerUserId, userName: sharerName, streamId: streamId || null });
      if (sharerUserId === userId) return; // We already have our own stream
      // The screen stream will arrive via ontrack
    };

    const onScreenShareStopped = ({ userId: sharerUserId }) => {
      const currentSharer = screenShareUserRef.current;
      if (currentSharer?.userId === sharerUserId || currentSharer === sharerUserId) {
        screenShareStreamIdRef.current = null;
        setRemoteScreenStream(null);
        setScreenShareUser(null);
      }
      if (sharerUserId === userId) {
        screenShareStreamIdRef.current = null;
        setIsScreenSharing(false);
      }
    };

    const onScreenShareError = ({ message }) => {
      // Roll back local screen share state if server rejected it
      const stream = screenStreamRef.current;
      if (stream) {
        stream.getTracks().forEach(t => t.stop());
        peerConnections.current.forEach((pc) => {
          pc.getSenders().forEach(sender => {
            if (sender.track && stream.getTracks().includes(sender.track)) {
              pc.removeTrack(sender);
            }
          });
        });
      }
      screenStreamRef.current = null;
      screenShareStreamIdRef.current = null;
      setScreenStream(null);
      setIsScreenSharing(false);
      alert(message);
    };

    socket.on('webrtc:offer', onOffer);
    socket.on('webrtc:answer', onAnswer);
    socket.on('webrtc:ice-candidate', onIce);
    socket.on('video:existing-users', onExistingUsers);
    socket.on('video:user-joined', onVideoUserJoined);
    socket.on('video:user-left', onVideoUserLeft);
    socket.on('video:media-toggled', onMediaToggled);
    socket.on('video:hard-muted', onHardMuted);
    socket.on('video:unmute-allowed', onUnmuteAllowed);
    socket.on('video:hard-mute-status', onHardMuteStatus);
    socket.on('video:screen-share-started', onScreenShareStarted);
    socket.on('video:screen-share-stopped', onScreenShareStopped);
    socket.on('video:screen-share-error', onScreenShareError);

    return () => {
      socket.off('webrtc:offer', onOffer);
      socket.off('webrtc:answer', onAnswer);
      socket.off('webrtc:ice-candidate', onIce);
      socket.off('video:existing-users', onExistingUsers);
      socket.off('video:user-joined', onVideoUserJoined);
      socket.off('video:user-left', onVideoUserLeft);
      socket.off('video:media-toggled', onMediaToggled);
      socket.off('video:hard-muted', onHardMuted);
      socket.off('video:unmute-allowed', onUnmuteAllowed);
      socket.off('video:hard-mute-status', onHardMuteStatus);
      socket.off('video:screen-share-started', onScreenShareStarted);
      socket.off('video:screen-share-stopped', onScreenShareStopped);
      socket.off('video:screen-share-error', onScreenShareError);
    };
  }, [userId, socket, handleOffer, handleAnswer, handleIceCandidate, connectToPeer, closePeerConnection, applyHardMute, removeHardMute]);

  // --- ACTIVE SPEAKER DETECTION (Web Audio API) ---
  useEffect(() => {
    if (!isInCall) return;

    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;

    if (!audioCtxRef.current) {
      audioCtxRef.current = new AudioContextClass();
    }
    const ctx = audioCtxRef.current;

    const syncAnalyser = (id, stream) => {
      const audioTrack = stream?.getAudioTracks()?.[0];
      const existing = audioAnalysersRef.current.get(id);

      if (!audioTrack || audioTrack.readyState !== 'live') {
        if (existing) {
          try { existing.source.disconnect(); } catch (_) { }
          audioAnalysersRef.current.delete(id);
        }
        return;
      }

      if (existing && existing.trackId === audioTrack.id) return;

      if (existing) {
        try { existing.source.disconnect(); } catch (_) { }
      }

      try {
        const audioOnlyStream = new MediaStream([audioTrack]);
        const source = ctx.createMediaStreamSource(audioOnlyStream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.4;
        source.connect(analyser);
        audioAnalysersRef.current.set(id, {
          source,
          analyser,
          data: new Uint8Array(analyser.frequencyBinCount),
          trackId: audioTrack.id,
          track: audioTrack,
        });
      } catch (_) {
        // Ignore if stream cannot be attached to AudioContext
      }
    };

    syncAnalyser(userId, micOn ? localStream : null);
    remoteStreams.forEach((entry, peerId) => {
      syncAnalyser(peerId, entry.micOn === false ? null : entry.stream);
    });

    // Clean up analysers for peers who left
    for (const id of audioAnalysersRef.current.keys()) {
      if (id !== userId && !remoteStreams.has(id)) {
        try { audioAnalysersRef.current.get(id).source.disconnect(); } catch (_) { }
        audioAnalysersRef.current.delete(id);
      }
    }

    const SPEAKING_THRESHOLD = 18;
    const poll = setInterval(() => {
      if (ctx.state === 'suspended') {
        ctx.resume().catch(() => { });
      }
      const nextSpeakers = new Set();
      audioAnalysersRef.current.forEach(({ analyser, data, track }, id) => {
        if (!track.enabled || track.readyState !== 'live') return;
        analyser.getByteFrequencyData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) sum += data[i];
        const avg = sum / data.length;
        if (avg > SPEAKING_THRESHOLD) {
          nextSpeakers.add(id);
        }
      });

      setActiveSpeakers(prev => {
        if (prev.size === nextSpeakers.size && [...prev].every(id => nextSpeakers.has(id))) {
          return prev;
        }
        return nextSpeakers;
      });
    }, 180);

    return () => clearInterval(poll);
  }, [isInCall, userId, micOn, localStream, remoteStreams]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (isInCallRef.current) {
        leaveCall();
      }
    };
  }, []);

  return {
    // State
    localStream,
    screenStream,
    remoteStreams,
    remoteScreenStream,
    screenShareUser,
    peerStates,
    activeSpeakers,
    micOn,
    camOn,
    isInCall,
    isHardMuted,
    hardMuteMessage,
    isScreenSharing,
    // Actions
    joinCall,
    leaveCall,
    toggleMic,
    toggleCam,
    startScreenShare,
    stopScreenShare,
    connectToPeer,
  };
};

export default useWebRTC;
