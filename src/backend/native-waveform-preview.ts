// Native archive geometry from the authoritative recording only. No answers,
// keys, generated noise or decorative envelope contribute to these points.
import { decode } from '../audio/decoder.js';
import { parseWav } from '../audio/wav.js';
import { MAX_ACCEPTED_WAV_BYTES, SAMPLE_RATE } from '../audio/constants.js';
import { CodecError } from '../audio/error.js';

export interface NativeWaveformPreview {
  version: 1;
  durationMs: number;
  /** Exactly96 signed, peak-normalized PCM samples, quantized to -127...127. */
  points: number[];
}

export function nativeWaveformPreview(bytes: Uint8Array): NativeWaveformPreview {
  if(bytes.byteLength>MAX_ACCEPTED_WAV_BYTES)throw new CodecError('Recording exceeds the accepted WAV size.','WAV_FORMAT');
  const packet=bytes.slice();
  // Match the web archive's validation boundary and discard the ciphertext.
  decode(packet);
  const {dataOffset,dataSamples}=parseWav(packet);
  const samples=new DataView(packet.buffer,packet.byteOffset+dataOffset,dataSamples*2);
  let peak=0;
  for(let i=0;i<dataSamples;i++)peak=Math.max(peak,Math.abs(samples.getInt16(i*2,true)));
  if(!peak)throw new Error('The recording has no signal samples.');
  const count=96,points:number[]=[];
  for(let i=0;i<count;i++){
    // This exact96-bin/0...16 phase walk is the existing web archive sampler.
    const start=Math.floor(i*dataSamples/count),end=Math.floor((i+1)*dataSamples/count);
    const index=Math.min(end-1,Math.floor((start+end-1)/2)+i%17);
    const point=Math.round(samples.getInt16(index*2,true)/peak*127);
    points.push(point===0?0:point); // Canonical JSON integer zero, never -0.
  }
  // Canonical frames are whole milliseconds; round valid padded PCM by <=0.5ms.
  return{version:1,durationMs:Math.round(dataSamples*1000/SAMPLE_RATE),points};
}
