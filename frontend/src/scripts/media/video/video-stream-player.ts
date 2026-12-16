import type { Socket } from "socket.io-client";
import logger from "../../../logger";
import {
    BufferHealthManager,
    VideoTimeContext,
} from "../buffer-health-manager";
import { MediaState, type MediaPlayer } from "../media-player";
import { VideoContext } from "./video-context";
import WorkerDecoder from "./video-decoder?worker";
import { VideoStreamSocket } from "./video-stream-socket";

export class VideoStreamPlayer implements MediaPlayer {
    #videoContext: VideoContext;
    #stream: VideoStreamSocket;
    #bufferHealthManager: BufferHealthManager;
    #decoder: Worker;

    #state: MediaState;

    onStateChange: (state: MediaState) => void;

    constructor(socket: Socket, canvas: OffscreenCanvas) {
        this.#videoContext = new VideoContext();

        this.#bufferHealthManager = new BufferHealthManager();
        this.#bufferHealthManager.setMediaContext(
            new VideoTimeContext(this.#videoContext),
        );
        this.#stream = new VideoStreamSocket(
            socket,
            this.#bufferHealthManager,
            this.#decode.bind(this),
        );

        this.#decoder = new WorkerDecoder();
        this.#decoder.postMessage({ action: "init", canvas: canvas }, [canvas]);
        this.#decoder.addEventListener("message", (msg: MessageEvent<any>) => {
            if (msg.data.action == "currentTime") {
                const currentTime = msg.data.currentTime / 1e6;
                if (!this.#bufferHealthManager.getStartedAt())
                    this.#bufferHealthManager.setStartedAt(currentTime);
                this.#videoContext.currentTimestamp = currentTime;
            } else if (msg.data.action == "flowchange") {
                if (msg.data.flowing) {
                    console.log("We be running!")
                    this.#state = MediaState.Playing
                    this.#callOnStateChange();
                } else {
                    console.log("We be underflowing!")
                    this.#state = MediaState.Underflowing
                    this.#callOnStateChange();
                }
            }
        });

        this.#stream.setOnResetCallback(this.onReset.bind(this));
    }

    getState(): MediaState {
        return this.#state;
    }

    async onReset() {
        logger.info("resetting the video decoder!");
        this.#decoder.postMessage({ action: "reset" });
        this.#videoContext.currentTimestamp = 0;
    }

    start() {
        this.#stream.syncToStream();
    }

    reset() {
        this.#stream.reset();
    }

    stop() {
        this.#stream.stopFetchInterval();
    }

    pause() {
        this.#state = MediaState.Paused
        this.#decoder.postMessage({ action: "pause" });
    }

    resume() {
        this.#state = MediaState.Playing
        this.#decoder.postMessage({ action: "resume" });
    }

    close() {
        this.#stream.close();
        this.#decoder.postMessage({ action: "close" });
    }

    #callOnStateChange() {
        if (this.onStateChange)
            this.onStateChange(this.#state)
    }

    #decode(chunks: Uint8Array<ArrayBufferLike>) {
        this.#decoder.postMessage({ action: "buffer", chunks }, [chunks]);
    }

    setRendererIdle(isIdle: boolean) {
        this.#decoder.postMessage({ action: "setIdle", isIdle: isIdle });
    }

    setExternalClockReference(timestamp: number) {
        this.#decoder.postMessage({
            action: "externalClock",
            timestamp,
        });
    }
}
