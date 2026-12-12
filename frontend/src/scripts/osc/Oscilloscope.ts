import { type ShallowRef } from "vue";

export class Oscilloscope {
    #canvascontext: CanvasRenderingContext2D;
    #canvas: ShallowRef<HTMLCanvasElement>;
    #analyser: ShallowRef<AnalyserNode>;

    #bufferLength = 0;
    #dataArray: Uint8Array<ArrayBuffer>;

    lineColor: string = "#fff";
    backgroundColor: string = "#000";
    lineWidth: number = 2;

    constructor(
        canvas: ShallowRef<HTMLCanvasElement>,
        analyser?: ShallowRef<AnalyserNode>,
        fftSize?: number,
    ) {
        this.#canvas = canvas;
        this.#canvascontext = canvas.value.getContext("2d", {
            willReadFrequently: true,
        });

        if (analyser) this.setAnalyzer(analyser, fftSize);
    }

    setAnalyzer(analyser: ShallowRef<AnalyserNode>, fftSize?: number) {
        this.#analyser = analyser;
        this.setfftSize(fftSize);
    }

    setfftSize(fftSize: number) {
        if (this.#analyser.value === null) return;
        const powered = Math.min(Math.max(32, Math.pow(2, fftSize)), 32768);

        this.#analyser.value.fftSize = powered;
        this.#bufferLength = this.#analyser.value.frequencyBinCount;
        this.#dataArray = new Uint8Array(this.#bufferLength);
        this.#analyser.value.getByteTimeDomainData(this.#dataArray);
    }

    draw() {
        this.#analyser.value.getByteTimeDomainData(this.#dataArray);

        this.#canvascontext.fillStyle = this.backgroundColor;
        this.#canvascontext.clearRect(
            0,
            0,
            this.#canvas.value.width,
            this.#canvas.value.height,
        );

        this.#canvascontext.lineCap = "butt";
        this.#canvascontext.lineJoin = "bevel";
        this.#canvascontext.lineWidth = this.lineWidth;
        this.#canvascontext.strokeStyle = this.lineColor;

        this.#canvascontext.beginPath();

        const stepsize = Math.ceil(
            this.#bufferLength / this.#canvas.value.width,
        );

        const sliceWidth =
            ((this.#canvas.value.width * 1.0) / this.#bufferLength) * stepsize;
        const inverseHeight = this.#canvas.value.height / 2;
        let x = 0;

        for (let i = 0; i < this.#bufferLength - stepsize; i += stepsize) {
            const v = this.#dataArray[i] * 0.0078125;
            const y = v * inverseHeight;

            if (i === 0) {
                this.#canvascontext.moveTo(x, y);
            } else {
                this.#canvascontext.lineTo(x, y);
            }

            x += sliceWidth;
        }

        this.#canvascontext.lineTo(
            this.#canvas.value.width,
            this.#canvas.value.height / 2,
        );

        this.#canvascontext.stroke();
    }
}
