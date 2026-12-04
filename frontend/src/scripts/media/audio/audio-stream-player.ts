import { Bitrate } from "shared/types/audio-transfer";
import { Socket } from "socket.io-client";
import logger from "../../../logger";
import { AudioStreamSocket } from "./audio-stream-socket";
import type { ChanneledAudioBuffer } from "./AudioTypes";
import * as decoder from "./decoder-service";
import {
    AudioTimeContext,
    BufferHealthManager,
} from "../buffer-health-manager";

export class AudioStreamPlayer {
    #stream: AudioStreamSocket;
    #sessionId: number; // used to prevent race conditions between cancel/starts
    #audioCtx: AudioContext; // Created/Closed when this player starts/stops audio
    #audioSrcNodes: Array<AudioBufferSourceNode>; // Used to fix Safari Bug https://github.com/AnthumChris/fetch-stream-audio/issues/1
    #gainNode: GainNode;
    #bufferHealthManager: BufferHealthManager;
    #flushTimeoutId: NodeJS.Timeout;
    #bitrate: Bitrate;
    #volume: number;
    #analyzer: AnalyserNode;
    #paused: boolean;

    constructor(socket: Socket, bitrate: Bitrate, volume: number) {
        decoder.handlers.onDecode = this.#onDecode.bind(this);
        this.#bitrate = bitrate;
        this.#volume = volume;

        this.#bufferHealthManager = new BufferHealthManager();

        const stream = new AudioStreamSocket(
            socket,
            this.#bufferHealthManager,
            this.#bitrate,
            this.#decode.bind(this),
        );
        stream.setOnFileEndCallback(this.#flush.bind(this));
        stream.setOnResetCallback(this.#flush.bind(this));
        this.#stream = stream;

        this.reset();
    }

    async loadDecoder() {
        await decoder.load();
    }

    setBitrate(bitrate: Bitrate) {
        this.#bitrate = bitrate;
        if (this.#stream) this.#stream.setBitrate(bitrate);
    }

    setVolume(volume: number) {
        this.#volume = volume;
        if (this.#audioCtx !== null) this.#gainNode.gain.value = volume ** 1.5;
    }

    getAnalyzer() {
        return this.#analyzer;
    }

    reset() {
        this.#stream.reset();
        this.#bufferHealthManager.reset();
        decoder.clear();

        if (this.#sessionId) {
            performance.clearMarks(this.downloadMarkKey);
        }

        this.#sessionId = null;
        if (this.#audioCtx) {
            this.#audioCtx.suspend();
            this.#audioCtx.close();
        }
        this.#audioCtx = null;
        this.#audioSrcNodes = [];
    }

    close() {
        this.#stream.reset();
        this.#stream = null;

        if (this.#audioCtx) {
            this.#audioCtx.suspend();
            this.#audioCtx.close();
        }

        for (const node of this.#audioSrcNodes) {
            node.disconnect;
            node.onended = null;
            node.stop();
        }
    }

    start() {
        this.#sessionId = performance.now();
        performance.mark(this.downloadMarkKey);
        this.#audioCtx = new window.AudioContext();
        this.#gainNode = this.#audioCtx.createGain();
        this.#analyzer = this.#audioCtx.createAnalyser();
        this.#gainNode.gain.value = this.#volume ** 1.5;
        this.#audioCtx.suspend();

        this.#bufferHealthManager.setMediaContext(
            new AudioTimeContext(this.#audioCtx),
        );
        this.#stream.start();
    }

    pause() {
        if (this.#audioCtx) {
            this.#paused = true;
            this.#audioCtx.suspend();
        }
    }

    resume() {
        if (this.#audioCtx) {
            this.#paused = false;
            this.#audioCtx.resume();
        }
    }

    getCurrentPlayPosition() {
        return this.#bufferHealthManager.getCurrentPlayPosition();
    }

    getTotalDuration() {
        return this.#bufferHealthManager.getTotalDuration();
    }

    getDownloadedAudioTime() {
        return this.#bufferHealthManager.getDownloadedDuration();
    }

    getServerDelay() {
        return this.#bufferHealthManager.getDelay();
    }

    #flush() {
        this.#flushTimeoutId = setTimeout(() => {
            decoder.flushAudio();
        }, 100);
    }

    #decode(buffer: Uint8Array<ArrayBufferLike>) {
        decoder.decodeAudio(buffer, this.#sessionId);
        clearTimeout(this.#flushTimeoutId);
    }

    // prevent race condition by checking sessionId
    #onDecode(event: any) {
        if (event.decoded.channelData) {
            if (!(this.#sessionId && this.#sessionId === event.sessionId)) {
                logger.warn("race condition detected for closed session");
                return;
            }
            if (!this.#paused) {
                this.#audioCtx.resume();
            }
            this.#schedulePlayback(event.decoded);
        }
    }

    get downloadMarkKey() {
        return `download-start-${this.#sessionId}`;
    }

    #schedulePlayback(buffer: ChanneledAudioBuffer) {
        const audioSrc = this.#audioCtx.createBufferSource(),
            audioBuffer = this.#audioCtx.createBuffer(
                buffer.numberOfChannels,
                buffer.length,
                buffer.sampleRate,
            );

        audioSrc.onended = () => {
            this.#audioSrcNodes.shift();

            if (
                this.#audioCtx.currentTime >
                this.#bufferHealthManager.getStartedAt() +
                    this.#bufferHealthManager.getTotalTimeScheduled()
            ) {
                this.#audioCtx.suspend();
            }
        };

        // adding also ensures onended callback is fired in Safari
        this.#audioSrcNodes.push(audioSrc);

        // Use performant copyToChannel() if browser supports it
        for (let c = 0; c < buffer.numberOfChannels; c++) {
            if (audioBuffer.copyToChannel) {
                audioBuffer.copyToChannel(buffer.channelData[c], c);
            } else {
                const toChannel = audioBuffer.getChannelData(c);
                for (let i = 0; i < buffer.channelData[c].byteLength; i++) {
                    toChannel[i] = buffer.channelData[c][i];
                }
            }
        }

        let startDelay = 0;
        // initialize first play position.  initial clipping/choppiness sometimes occurs and intentional start latency needed
        // read more: https://github.com/WebAudio/web-audio-api/issues/296#issuecomment-257100626
        if (!this.#bufferHealthManager.getStartedAt()) {
            /* this clips in Firefox, plays */
            // const startDelay = audioCtx.baseLatency || (128 / audioCtx.sampleRate);

            /* this doesn't clip in Firefox (256 value), plays */
            // startDelay = this._audioCtx.baseLatency || (256 / this._audioCtx.sampleRate);

            // 100ms allows enough time for largest 60ms Opus frame to decode

            startDelay = 100 / 1000;

            /* this could be useful for firefox but outputLatency is about 250ms in FF. too long */
            // const startDelay = audioCtx.outputLatency || audioCtx.baseLatency || (128 / audioCtx.sampleRate);

            this.#bufferHealthManager.setStartedAt(
                this.#audioCtx.currentTime + startDelay,
            );
        }

        audioSrc.buffer = audioBuffer;
        audioSrc.connect(this.#gainNode);
        this.#gainNode.connect(this.#analyzer);
        this.#gainNode.connect(this.#audioCtx.destination);
        // audioSrc.connect(this.#audioCtx.destination);

        const startAt = Math.max(
            this.#audioCtx.currentTime,
            this.#bufferHealthManager.getStartedAt() +
                this.#bufferHealthManager.getTotalTimeScheduled(),
        ); // play at current time if underflowing

        audioSrc.start(startAt);
        this.#bufferHealthManager.addTotalTimeScheduled(audioBuffer.duration);
    }
}
