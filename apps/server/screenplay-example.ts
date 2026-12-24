import type { ActContent, ScreenplayExample } from '../../packages/core/public/screenplay.ts';
import { generateScreenplayH3 } from './screenplay-h3.ts';

// This demonstration has no user-supplied inputs, credentials or access to
// saved sessions. The response below is model-shaped data, not a final prompt.
const umbrella: ActContent = {
  heading:'外景 · 校门口 · 雨天傍晚',
  beats:[
    {id:'umbrella',kind:'action',speaker:'',cue:'两人继续向前走',startMs:0,durationMs:2500,
      text:'林岚在左，右手把伞柄往阿澈那边移了二十厘米。伞沿的水落在她左肩上。'},
    {id:'line',kind:'dialogue',speaker:'林岚',cue:'目视前方，轻声。左肩的衣料逐渐变深',startMs:2500,durationMs:2500,
      text:'我没事。'},
    {id:'look',kind:'action',speaker:'',cue:'无台词',startMs:5000,durationMs:2000,
      text:'阿澈看向左下方，发现她的肩膀湿了。他停下脚步。'},
  ],
};

export const umbrellaReply = {
  clips:[
    {index:1,
      opening:'Cinematic Japanese 2D animation with delicate hand-drawn character outlines, softly painted backgrounds, restrained facial acting, and realistic rain physics. A medium rear tracking shot follows two people walking side by side along a quiet school entrance path at dusk. Cool blue-gray daylight mixes with warm amber reflections stretching across the wet pavement. Lin Lan, a young woman with straight dark hair tied loosely at the nape of her neck, wearing a pale blue cotton jacket, walks on the left. A-Che, a young man in a charcoal jacket, walks on the right. They share a single dark navy umbrella.',
      events:[{index:1,
        zh:'双人背跟中景。林岚在画左，阿澈在画右。镜头与两人匀速同行。林岚不转头，右臂向右伸出约二十厘米，深蓝伞面轻倾，伞沿的水落向她刚露出的左肩。',
        en:'The camera tracks forward at their walking speed, maintaining a steady waist-up composition. Without turning her head, Lin Lan gradually extends her right forearm toward A-Che, shifting the umbrella shaft approximately twenty centimeters to the right. The canopy tilts slightly under the movement. A narrow stream of accumulated rainwater spills from its left edge, exposing her left shoulder to the rain. Both continue walking at the same pace. The faint creak of the umbrella ribs accompanies the shift.'}],
      soundZh:'伞面密雨，两组浅水脚步交替。移伞时伞骨轻响一声。'},
    {index:2,
      opening:"a close-up tracking alongside Lin Lan's left profile, matching the movement of the falling water from the previous shot.",
      events:[{index:1,
        zh:'接上一镜的落水，切左侧脸近景。湿痕在浅蓝棉布肩缝连成一片。镜头缓慢微推，林岚仍望着前方，抿唇后嘴角略扬，握伞的手没有收回。',
        en:'Her exposed shoulder occupies the lower foreground, with the dark umbrella canopy forming a diagonal boundary above her head. Individual droplets strike the pale fabric, forming small dark spots that gradually merge into an irregular wet patch along the shoulder seam. The camera pushes in with small amplitude at slow speed, bringing her eyes and the corner of her mouth into sharper focus. She keeps her gaze fixed ahead. Her lips press together briefly before relaxing into a small, almost imperceptible smile.',
        voice:'Lin Lan, the young woman with a soft, slightly breathy voice and a restrained speaking pace',
        delivery:'quietly',
        afterSpeech:'Her lips move naturally with each syllable. She continues holding the umbrella toward A-Che. The sound of rain striking her exposed clothing becomes slightly more distinct.'}],
      soundZh:'台词轻、略带气声。雨落棉布的细响逐渐清晰。'},
    {index:3,
      opening:"a tight three-quarter profile of A-Che from behind Lin Lan's left shoulder.",
      events:[{index:1,
        zh:'越过林岚左肩看阿澈。左下前景停着三颗水珠。他先垂眼再转头，焦点从湿肩移到眼睛。他放慢最后一步，镜头随他停住。她的肩膀略向前移。他微启双唇，没有出声。',
        en:'Three small beads of water cling to the darkened fabric in the lower-left foreground. A-Che occupies the right half of the frame beneath the sheltered side of the umbrella. His eyes shift downward toward the wet shoulder before his head follows with a slight turn. His eyebrows draw together subtly. The camera performs a gentle rack focus from the wet fabric to his eyes. His next step lands more slowly than the previous ones, and he comes to a stop. The camera eases to a halt with him. Lin Lan\'s shoulder moves slightly forward through the foreground while his position remains fixed. His lips part as if preparing to speak, then remain still. Hold on his silent reaction until the seventh second.'}],
      soundZh:'阿澈的脚步声停下，只余林岚的脚步和雨声。无配乐。'},
  ],
  soundscape:'Continuous fine rain patters against the stretched umbrella fabric, with a softer layer of rainfall on the surrounding pavement. Two pairs of footsteps produce alternating shallow splashes. A brief metallic creak accompanies the umbrella\'s movement, followed by a thin stream of water striking cotton. In the final shot, one pair of footsteps stops while the other continues, leaving the steady rainfall exposed in the remaining silence.',
  music:'N/A',
};

export async function replayUmbrellaExample():Promise<ScreenplayExample> {
  const content=structuredClone(umbrella);
  const [clip]=await generateScreenplayH3({
    act:content,beatIds:content.beats.map(b=>b.id),continuous:true,
    instruction:'日系二维动画，背跟、湿肩特写、阿澈反应。用雨声和脚步衔接，无配乐。',
    signal:new AbortController().signal,
    client:{complete:async()=>({content:JSON.stringify(umbrellaReply),finishReason:'stop',toolCalls:[],raw:null})},
  });
  if (!clip || clip.shots?.length!==3 || clip.durationMs!==7000) throw new Error('screenplay-example-unavailable');
  return {title:'偏向你的伞',content,clip};
}
