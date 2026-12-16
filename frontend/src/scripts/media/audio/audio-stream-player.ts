import { Socket } from "socket.io-client";
import { shallowRef, type ShallowRef } from "vue";

import * as decoder from "./decoder-service";

import { Bitrate } from "shared/types/audio-transfer";
import logger from "../../../logger";
import {
    AudioTimeContext,
    BufferHealthManager,
} from "../buffer-health-manager";
import { MediaState, type MediaPlayer } from "../media-player";
import type { ChanneledAudioBuffer } from "./AudioTypes";
import { AudioStreamSocket } from "./audio-stream-socket";

export class AudioStreamPlayer implements MediaPlayer {
    #audioCtx: AudioContext; // Created/Closed when this player starts/stops audio
    #analyzer: ShallowRef<AnalyserNode> = shallowRef(null);
    #gainNode: GainNode;

    #stream: AudioStreamSocket;
    #bufferHealthManager: BufferHealthManager;
    #bitrate: Bitrate;

    #decoderLoaded: boolean = false;
    #flushTimeoutId: NodeJS.Timeout;
    #sessionId: number; // used to prevent race conditions between cancel/starts

    #state: MediaState;
    #volume: number;

    onStateChange: (state: MediaState) => void;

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
        stream.setOnResetCallback(this.#clearAudio.bind(this));
        this.#stream = stream;
    }
    

    getAnalyzerReference() {
        return this.#analyzer;
    }

    getAudioLatency() {
        if (!this.#audioCtx) return 0.0;
        return this.#audioCtx.outputLatency;
    }

    getCurrentPlayPosition() {
        return this.#bufferHealthManager.getCurrentPlayPosition();
    }

    getDownloadedAudioTime() {
        return this.#bufferHealthManager.getDownloadedDuration();
    }

    getServerDelay() {
        return this.#bufferHealthManager.getDelay();
    }

    getState(): MediaState {
        return this.#state;
    }

    getTotalDuration() {
        return this.#bufferHealthManager.getTotalDuration();
    }

    async start() {
        await this.#loadDecoder();
        this.#sessionId = performance.now();
        if (this.#audioCtx === null) {
            this.#createAudioContext();
            this.#bufferHealthManager.setMediaContext(
                new AudioTimeContext(this.#audioCtx),
            );
        }

        this.#stream.syncToStream();
    }

    async reset() {
        await this.#clearAudio();
        this.#stream.reset();
    }

    close() {
        this.#stream.close();
        this.#stream = null;

        if (this.#audioCtx && this.#audioCtx.state != "closed") {
            this.#audioCtx.close();
        }
    }

    pause() {
        if (this.#audioCtx) {
            this.#state = MediaState.Paused;
            this.#audioCtx.suspend();
        }
    }

    resume() {
        if (this.#audioCtx) {
            this.#state = MediaState.Playing;
            this.#audioCtx.resume();
        }
    }

    setBitrate(bitrate: Bitrate) {
        this.#bitrate = bitrate;
        if (this.#stream) this.#stream.setBitrate(bitrate);
    }

    setVolume(volume: number) {
        this.#volume = volume;
        if (this.#audioCtx && this.#gainNode)
            this.#gainNode.gain.value = volume ** 1.5;
    }

    async #clearAudio() {
        await decoder.clear();

        if (this.#audioCtx && this.#audioCtx.state != "closed") {
            await this.#audioCtx.close();
        }

        this.#audioCtx = null;

        this.#sessionId = performance.now();
        await this.#createAudioContext();

        this.#bufferHealthManager.setMediaContext(
            new AudioTimeContext(this.#audioCtx),
        );
    }

    async #createAudioContext() {
        this.#audioCtx = new window.AudioContext();
        this.#gainNode = this.#audioCtx.createGain();
        this.#analyzer.value = this.#audioCtx.createAnalyser();
        this.#gainNode.gain.value = this.#volume ** 1.5;
        await this.#audioCtx.suspend();
    }

    async #loadDecoder() {
        if (!this.#decoderLoaded) await decoder.load();
    }

    async #decode(buffer: Uint8Array<ArrayBufferLike>) {
        if (this.#state != MediaState.Paused && this.#audioCtx.state == "suspended") {
            await this.#audioCtx.resume();
        }
        decoder.decodeAudio(buffer, this.#sessionId);
        clearTimeout(this.#flushTimeoutId);
    }

    #callOnStateChange() {
        if (this.onStateChange)
            this.onStateChange(this.#state)
    }

    // prevent race condition by checking sessionId
    #onDecode(event: { decoded: ChanneledAudioBuffer; sessionId: number }) {
        if (event.decoded.channelData) {
            if (!(this.#sessionId && this.#sessionId === event.sessionId)) {
                logger.warn("race condition detected for closed session");
                return;
            }
            if (this.#state == MediaState.Underflowing) {
                this.#state = MediaState.Playing
                this.#callOnStateChange();
            }
            this.#schedulePlayback(event.decoded);
        }
    }

    #flush() {
        this.#flushTimeoutId = setTimeout(() => {
            decoder.flushAudio();
        }, 100);
    }

    #schedulePlayback(buffer: ChanneledAudioBuffer) {
        const audioSrc = this.#audioCtx.createBufferSource(),
            audioBuffer = this.#audioCtx.createBuffer(
                buffer.numberOfChannels,
                buffer.length,
                buffer.sampleRate,
            );

        audioSrc.onended = () => {
            if (
                this.#audioCtx.currentTime >
                this.#bufferHealthManager.getStartedAt() +
                    this.#bufferHealthManager.getTotalTimeScheduled()
            ) {
                console.log("audio underflow")
                this.#audioCtx.suspend();
                this.#state = MediaState.Underflowing
                this.#callOnStateChange();
            }
        };

        for (let c = 0; c < buffer.numberOfChannels; c++) {
            audioBuffer.copyToChannel(buffer.channelData[c], c);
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
        this.#gainNode.connect(this.#analyzer.value);
        this.#gainNode.connect(this.#audioCtx.destination);

        const startAt = Math.max(
            this.#audioCtx.currentTime,
            this.#bufferHealthManager.getStartedAt() +
                this.#bufferHealthManager.getTotalTimeScheduled(),
        ); // play at current time if underflowing

        audioSrc.start(startAt);
        this.#bufferHealthManager.addTotalTimeScheduled(audioBuffer.duration);
    }
}
