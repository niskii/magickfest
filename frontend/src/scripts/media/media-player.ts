export interface MediaPlayer {
    pause(): void;
    resume(): void;
    getState(): MediaState;
    onStateChange: (state: MediaState) => void;
}

export enum MediaState {
    Playing,
    Paused,
    Underflowing
}