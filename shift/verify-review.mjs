import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {samples,readRecord,bytes} from './review.mjs'
import {hash} from '../edge-runtime/device.mjs'
import assert from 'node:assert/strict'
const files=new Map()
const run=(args)=>execFileSync('ffmpeg',['-v','error',...args],{maxBuffer:8000000})
for(const item of samples){
 const video=item.video
 if(video){
 if(!files.has(video.sha))files.set(video.sha,JSON.parse(execFileSync('ffprobe',['-v','error','-select_streams','v:0','-show_frames','-show_entries','frame=best_effort_timestamp,best_effort_timestamp_time:stream=time_base','-of','json',video.file])))
 const data=files.get(video.sha),frame=data.frames[video.index];assert.equal(frame.best_effort_timestamp,video.pts);assert.equal(Number(frame.best_effort_timestamp_time),video.seconds);assert.equal(data.streams[0].time_base,video.timeBase)
 const pixels=path=>run(['-i',path,...path===video.file?['-vf','select=eq(n\\,'+video.index+')']:[],'-frames:v','1','-pix_fmt','rgb24','-f','rawvideo','pipe:1'])
 assert.equal(hash(pixels(item.source)),hash(pixels(video.file)),item.id)
 }
 const [x,y,w,h]=item.rect;const bytes=run(['-i',item.source,'-vf','crop='+[w,h,x,y].join(':')+':exact=1,scale=768:-2','-frames:v','1','-map_metadata','-1','-f','image2pipe','-vcodec','mjpeg','-q:v','2','pipe:1']);assert.equal(hash(bytes),item.sha,item.id);const record=readRecord(item);assert.equal(record.sentSha,item.sha);assert.ok(record.facts);console.log(item.id,item.video?.pts??'static',record.sentSha.slice(0,12),'PASS')
}
