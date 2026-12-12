import type { MediaPacket } from "shared/types/audio-transfer";
import { Socket } from "socket.io-client";
import config from "../../config/client.json";
import logger from "../../logger";
import { BufferHealthManager } from "./buffer-health-manager";

export abstract class MediaSocket {
    protected socket: Socket;
    protected bufferHealthManager: BufferHealthManager;
    protected lastChunkPage: number = 0;
    protected isFetching = false;
    protected needsSync = false;
    protected isSyncing = false;

    protected abstract fetchCurrent(): void;
    protected abstract fetchNext(): void;

    protected abstract removeListeners(): void;

    protected onOutput: (buffer: Uint8Array<ArrayBufferLike>) => void;
    #onFileEnd?: () => void;
    #onReset?: () => Promise<void>;

    #fetchTimer: number;

    constructor(
        socket: Socket,
        bufferHealthManager: BufferHealthManager,
        output: (buffer: Uint8Array<ArrayBufferLike>) => void,
    ) {
        this.onOutput = output;
        this.socket = socket;
        this.bufferHealthManager = bufferHealthManager;
    }

    /**
     * Setter for the function to call when the media ends.
     * @param callback function to call
     */
    setOnFileEndCallback(callback: () => void) {
        this.#onFileEnd = callback;
    }

    /**
     * Setter for the function to call when the instance is reset.
     * @param callback function to call
     */
    setOnResetCallback(callback: () => Promise<void>) {
        this.#onReset = callback;
    }

    callOnFileEnd() {
        if (this.#onFileEnd) this.#onFileEnd();
    }

    initializeBufferHealth(mediaPacket: MediaPacket) {
        this.bufferHealthManager.setInitialHealth(
            mediaPacket.ServerTime,
            mediaPacket.Timestamp,
            mediaPacket.TotalDuration,
        );
    }

    updateBufferHealth(mediaPacket: MediaPacket) {
        this.bufferHealthManager.setLatestServerTime(mediaPacket.ServerTime);
    }

    protected checkResync(currentServerTime: number) {
        if (
            this.bufferHealthManager.getCurrentPlayPosition() <
            currentServerTime - config.MaxOutOfSync
        ) {
            this.needsSync = true;
        }
    }

    syncToStream() {
        this.reset();

        this.isSyncing = true;
        this.fetchCurrent();

        this.stopFetchInterval();
        this.#fetchTimer = window.setInterval(async () => {
            if (!this.isSyncing && this.needsSync) {
                if (this.#onReset) await this.#onReset();
                this.syncToStream();

                return;
            }

            if (this.bufferHealthManager.isBelowThreshold()) this.fetchNext();
        }, config.FetchInterval);
    }

    stopFetchInterval() {
        window.clearInterval(this.#fetchTimer);
    }

    close() {
        this.stopFetchInterval();
        this.removeListeners();
    }

    reset() {
        this.stopFetchInterval();
        this.needsSync = false;
        this.isSyncing = false;
        this.isFetching = false;
        this.lastChunkPage = 0;
        this.bufferHealthManager.reset();
    }

    /**
     * Checks for null and page validity.
     * @param chunk to validate
     * @returns true if the chunk is valid
     */
    validateChunk(chunk: MediaPacket) {
        return chunk !== null && this.lastChunkPage !== chunk.PacketEnd;
    }

    logDelay(serverTime: number) {
        logger.info(
            "starting point",
            this.bufferHealthManager.getStartPosition(),
            "context time",
            this.bufferHealthManager.getCurrentTime(),
            "Delay of:",
            this.bufferHealthManager.getDelay(),
            (
                serverTime - this.bufferHealthManager.getCurrentPlayPosition()
            ).toFixed(2),
            "Buffer Duration:",
            this.bufferHealthManager.getDownloadedDuration().toFixed(2),
            "in:",
            this.constructor.name,
        );
    }
}
