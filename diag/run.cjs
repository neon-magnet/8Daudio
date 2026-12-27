const ort=require('onnxruntime-node');const o=JSON.parse(process.argv[2]);
(async()=>{const s=await ort.InferenceSession.create(process.env.M,o);console.log('created');
const T=new ort.Tensor('float32',new Float32Array(4*3072*256),[1,4,3072,256]);
for(let i=0;i<3;i++){const t=Date.now();await s.run({input:T});console.log('run',i,Date.now()-t,'ms rss',process.resourceUsage().maxRSS)}
console.log('OK');process.exit(0)})().catch(e=>{console.log('ERR',e.message);process.exit(1)});
