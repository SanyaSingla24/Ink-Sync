import { useRef, useEffect, useCallback } from 'react';
import { Mic, MicOff, Video, VideoOff, Crown, Pin, PinOff, Loader2, WifiOff } from 'lucide-react';

const VideoTile = ({
  stream,
  userName,
  isLocal = false,
  isMuted = false,
  isCameraOff = false,
  isCreator = false,
  isHardMuted = false,
  isRoomCreator = false,
  isSpeaking = false,
  connectionState = null,
  isPinned = false,
  onTogglePin,
  userId,
  onHardMute,
  onUnmuteAllow,
}) => {
  const videoRef = useRef(null);

  const videoTracks = stream?.getVideoTracks() || [];
  const showVideo = Boolean(
    stream &&
    !isCameraOff &&
    videoTracks.some((track) => track.readyState === 'live')
  );

  // Attach stream and play whenever stream or showVideo changes
  const attachStream = useCallback(() => {
    const video = videoRef.current;
    if (!video || !stream) return;

    if (video.srcObject !== stream) {
      video.srcObject = stream;
    }
    if (showVideo) {
      video.play().catch((err) => {
        console.warn('Video autoplay prevented for', userName, err);
      });
    }
  }, [stream, showVideo, userName]);

  useEffect(() => {
    attachStream();
  }, [attachStream]);

  // Callback ref so that whenever the video DOM node mounts, stream is attached immediately
  const setVideoRef = useCallback((el) => {
    videoRef.current = el;
    if (el && stream) {
      if (el.srcObject !== stream) {
        el.srcObject = stream;
      }
      if (showVideo) {
        el.play().catch((err) => {
          console.warn('Video autoplay prevented for', userName, err);
        });
      }
    }
  }, [stream, showVideo, userName]);

  const initials = userName?.charAt(0)?.toUpperCase() || '?';

  const isConnecting = !isLocal && (connectionState === 'new' || connectionState === 'connecting');
  const isReconnecting = !isLocal && connectionState === 'disconnected';

  return (
    <div
      className={`relative group rounded-xl overflow-hidden bg-slate-800 aspect-video flex items-center justify-center shadow-lg transition-all duration-200 border ${
        isSpeaking && !isMuted && !isHardMuted
          ? 'border-emerald-400 ring-2 ring-emerald-400/70 shadow-emerald-500/20'
          : isPinned
            ? 'border-indigo-400 ring-1 ring-indigo-400/50'
            : 'border-slate-700/50'
      }`}
    >
      {/* Video — always kept in DOM to preserve srcObject across camera toggles */}
      <video
        ref={setVideoRef}
        autoPlay
        playsInline
        muted={isLocal}
        className={`w-full h-full object-cover ${isLocal ? 'scale-x-[-1]' : ''} ${showVideo ? 'block' : 'hidden'}`}
      />

      {/* Avatar placeholder shown when camera is off */}
      {!showVideo && (
        <div className="flex flex-col items-center gap-2">
          <div className="w-14 h-14 rounded-full bg-gradient-to-br from-indigo-500 to-purple-600 flex items-center justify-center text-white text-xl font-bold shadow-lg">
            {initials}
          </div>
        </div>
      )}

      {/* Name & status overlay */}
      <div className="absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/70 to-transparent px-3 py-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            <span className="text-white text-xs font-medium truncate max-w-[100px]">
              {isLocal ? 'You' : userName}
            </span>
            {isCreator && <Crown className="w-3 h-3 text-amber-400" />}
          </div>
          <div className="flex items-center gap-1">
            {isMuted || isHardMuted ? (
              <div className="p-0.5 bg-red-500/80 rounded-full" title={isHardMuted ? 'Muted by host' : 'Muted'}>
                <MicOff className="w-3 h-3 text-white" />
              </div>
            ) : (
              <div className="p-0.5 bg-green-500/80 rounded-full">
                <Mic className="w-3 h-3 text-white" />
              </div>
            )}
            {isCameraOff ? (
              <div className="p-0.5 bg-red-500/80 rounded-full">
                <VideoOff className="w-3 h-3 text-white" />
              </div>
            ) : (
              <div className="p-0.5 bg-green-500/80 rounded-full">
                <Video className="w-3 h-3 text-white" />
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Connection state indicator for remote peers */}
      {(isConnecting || isReconnecting) && (
        <div className={`absolute top-2 left-2 px-2 py-0.5 text-white text-[10px] font-medium rounded-full flex items-center gap-1 backdrop-blur-sm ${
          isReconnecting ? 'bg-amber-600/85' : 'bg-slate-900/75'
        }`}>
          {isReconnecting ? (
            <>
              <WifiOff className="w-2.5 h-2.5" /> Reconnecting…
            </>
          ) : (
            <>
              <Loader2 className="w-2.5 h-2.5 animate-spin" /> Connecting…
            </>
          )}
        </div>
      )}

      {/* Hard-mute indicator */}
      {isHardMuted && !isLocal && (
        <div className={`absolute ${isConnecting || isReconnecting ? 'top-8' : 'top-2'} left-2 px-1.5 py-0.5 bg-red-500/90 text-white text-[10px] font-semibold rounded-full flex items-center gap-1`}>
          <MicOff className="w-2.5 h-2.5" /> Muted by host
        </div>
      )}

      {/* Hover action controls (pin + creator mute) */}
      <div className="absolute top-2 right-2 opacity-0 group-hover:opacity-100 transition-opacity flex gap-1">
        {onTogglePin && (
          <button
            onClick={() => onTogglePin(userId)}
            className={`p-1.5 text-white rounded-lg shadow-lg transition ${
              isPinned ? 'bg-indigo-600 hover:bg-indigo-500' : 'bg-slate-900/75 hover:bg-slate-800'
            }`}
            title={isPinned ? 'Unpin video' : 'Pin video'}
          >
            {isPinned ? <PinOff className="w-3 h-3" /> : <Pin className="w-3 h-3" />}
          </button>
        )}
        {isRoomCreator && !isLocal && !isCreator && (
          isHardMuted ? (
            <button
              onClick={() => onUnmuteAllow?.(userId)}
              className="px-2 py-1 bg-green-600 hover:bg-green-700 text-white text-[10px] font-semibold rounded-lg shadow-lg transition"
              title="Allow to unmute"
            >
              Allow unmute
            </button>
          ) : (
            <button
              onClick={() => onHardMute?.(userId)}
              className="px-2 py-1 bg-red-600 hover:bg-red-700 text-white text-[10px] font-semibold rounded-lg shadow-lg transition"
              title="Mute participant"
            >
              Mute
            </button>
          )
        )}
      </div>
    </div>
  );
};

export default VideoTile;
