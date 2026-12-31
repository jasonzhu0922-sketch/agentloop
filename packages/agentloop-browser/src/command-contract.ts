import { AppError } from '@zhujun/agentloop';
interface CommandSpec { usage: string; minimum: number; flags?: Readonly<Record<string, boolean>> }
// One source for accepted CLI arguments, repair diagnostics and the host guide.
const SPECS = {
  skills:{usage:'get core',minimum:2}, open:{usage:'<http(s)-url>',minimum:1},
  snapshot:{usage:'[-i] [-c] [-d <depth>] [--selector <css>]',minimum:0,flags:{'-i':false,'--interactive':false,'-c':false,'--compact':false,'-d':true,'--depth':true,'--selector':true,'--cursor':false,'--diff':false,'--max-output':true}},
  click:{usage:'<selector-or-ref> [--force] [--button <button>]',minimum:1,flags:{'--force':false,'--button':true}},
  dblclick:{usage:'<selector-or-ref> [--force]',minimum:1,flags:{'--force':false}},
  fill:{usage:'<selector-or-ref> <value> [--force]',minimum:2,flags:{'--force':false}},
  type:{usage:'<selector-or-ref> <text> [--delay <ms>]',minimum:2,flags:{'--delay':true}},
  press:{usage:'<key>',minimum:1},keyboard:{usage:'<type|inserttext|down|up> <text-or-key>',minimum:2},
  hover:{usage:'<selector-or-ref>',minimum:1},focus:{usage:'<selector-or-ref>',minimum:1},
  check:{usage:'<selector-or-ref>',minimum:1},uncheck:{usage:'<selector-or-ref>',minimum:1},
  select:{usage:'<selector-or-ref> <value> [--by <mode>]',minimum:2,flags:{'--by':true}},
  scroll:{usage:'<direction> [pixels]',minimum:1},scrollintoview:{usage:'<selector-or-ref>',minimum:1},
  back:{usage:'',minimum:0},forward:{usage:'',minimum:0},reload:{usage:'',minimum:0},
  get:{usage:'url | title | <text|html|value|count|box|styles> <selector-or-ref> | attr <selector-or-ref> <name>',minimum:1},
  is:{usage:'<visible|enabled|checked> <selector-or-ref>',minimum:2},
  find:{usage:'<role|text|label|placeholder|alt|title|testid|first|last> <value> <click|dblclick|hover|focus|check|uncheck|text|html|count|fill|type|select> [value for fill/type/select] [--name <name>] [--exact] [--nth <index>]; nth <index> <selector> <action>',minimum:3,flags:{'--name':true,'--exact':false,'--nth':true}},
  wait:{usage:'<selector-or-ms> | --text <text> | --url <pattern> | --fn <page-js-condition> | --load <state>',minimum:0,flags:{'--text':true,'--url':true,'--fn':true,'--load':true}},
  tab:{usage:'[list|<index>|new [http(s)-url]|close [index]]',minimum:0},frame:{usage:'<selector-or-ref|main>',minimum:1},
  console:{usage:'',minimum:0},errors:{usage:'',minimum:0},
} as const satisfies Record<string,CommandSpec>;
export const COMMANDS = Object.keys(SPECS) as (keyof typeof SPECS)[];
export interface BrowserCommand { command: keyof typeof SPECS; args: string[] }
export const commandUsage = (command:BrowserCommand['command']) => `${command} ${SPECS[command].usage}`.trim();
export const browserCommandGuide = () => COMMANDS.map(command=>`- ${commandUsage(command)}`).join('\n');
export function parseBrowserCommand(value: unknown): BrowserCommand {
  const invalid = (path: string, message='browser_arguments_invalid') => new AppError('BAD_REQUEST',message,400,{code:'invalid_tool_argument',path});
  if (!value || typeof value!=='object' || Array.isArray(value)) throw invalid('/');
  const input=value as Record<string,unknown>;
  if(Object.keys(input).some(k=>!['command','args'].includes(k)))throw invalid('/');
  if(!COMMANDS.includes(input.command as BrowserCommand['command']))throw invalid('/command');
  if(!Array.isArray(input.args)||input.args.length>48||input.args.some(a=>typeof a!=='string'||a.length>16000)||JSON.stringify(input.args).length>48000)throw invalid('/args');
  const command=input.command as BrowserCommand['command'],args=input.args as string[],spec:CommandSpec=SPECS[command];
  const flags:Readonly<Record<string,boolean>>={'--help':false,'-h':false,'--observe':false,'--timeout':true,...spec.flags};
  const usage=()=>invalid('/args',`browser_arguments_invalid: use ${commandUsage(command)}`);
  const positional:string[]=[];let literal=false;
  for(let i=0;i<args.length;i++){
    const arg=args[i];if(arg==='--'){literal=true;continue;}
    // Host binding never comes from model arguments, including after separators.
    if(/^--(?:session|cdp|profile|executable-path|allowed-domains|filename|auto-connect)(?:=|$)/.test(arg))throw invalid(`/args/${i}`,'browser_binding_managed_by_runtime');
    if(literal||!arg.startsWith('-')||/^-[0-9]/.test(arg)){positional.push(arg);continue;}
    const [flag]=arg.split('=');if(!(flag in flags))throw invalid(`/args/${i}`,`browser_flag_not_available: use ${commandUsage(command)}`);
    if(flags[flag]&&!arg.includes('=')){if(args[i+1]===undefined||args[i+1].startsWith('--'))throw usage();i++;}
  }
  if(args.includes('--help')||args.includes('-h'))return{command,args:[...args]};
  if(positional.length<spec.minimum)throw usage();
  if(command==='skills'&&(args.length!==2||args[0]!=='get'||args[1]!=='core'))throw usage();
  if(command==='get'){
    const kind=positional[0];if(!['url','title','text','html','value','attr','count','box','styles'].includes(kind))throw usage();
    if(positional.length<(kind==='attr'?3:['url','title'].includes(kind)?1:2))throw usage();
  }
  if(command==='find'){
    const [kind]=positional,actionIndex=kind==='nth'?3:2;
    if(!['role','text','label','placeholder','alt','title','testid','first','last','nth'].includes(kind))throw usage();
    const action=positional[actionIndex];if(!['click','dblclick','fill','type','hover','focus','check','uncheck','select','text','html','count'].includes(action))throw usage();
    const count=actionIndex+1+(['fill','type','select'].includes(action)?1:0);
    if(positional.length!==count)throw usage();
  }
  if(command==='wait'&&!positional.length&&!args.some(a=>/^--(?:text|url|fn|load)(?:=|$)/.test(a)))throw usage();
  if(command==='tab'&&positional[0]&&!['list','new','close'].includes(positional[0])&&!/^\d+$/.test(positional[0]))throw usage();
  return {command,args:[...args]};
}
