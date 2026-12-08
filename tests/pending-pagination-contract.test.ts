import {describe,expect,it,vi} from "vitest";
import {createHostClientHandlers,type PluginContext} from "@paperclipai/plugin-sdk";
import manifest from "../src/manifest.js";
import {createPendingInteractionNotifier} from "../src/notifications/pending-interactions.js";

describe("minimum supported host issue-list pagination contract",()=>{
  it("uses the SDK capability/scope gate and traverses second and third pages",async()=>{
    const companyId="11111111-1111-4111-8111-111111111111";
    const rows=Array.from({length:60},(_,i)=>({id:"22222222-2222-4222-8222-"+String(i+1).padStart(12,"0"),companyId,identifier:"TEST-"+(i+1),status:"in_review"}));
    // Paperclip 2026.1207.0 host delegates the normalized limit/offset once
    // to the issue service. This fixture represents that database boundary,
    // not a live PostgreSQL server.
    const windows:number[]=[];
    const services={issues:{list:vi.fn(async(params:any)=>{
      if(params.status!=="in_review")return [];
      windows.push(params.offset);
      return rows.slice(params.offset,params.offset+params.limit);
    })}};
    const handlers=createHostClientHandlers({pluginId:manifest.id,capabilities:manifest.capabilities,services:services as any});
    const get=vi.fn(async(id:string)=>rows.find(r=>r.id===id)??null);
    const ctx={issues:{list:(params:any)=>handlers["issues.list"](params,{invocationScope:{companyId}} as any),
      get,listInteractions:vi.fn(async()=>[])},state:{get:vi.fn(async()=>null),set:vi.fn(async()=>undefined)},
      http:{fetch:vi.fn()},metrics:{write:vi.fn()},logger:{warn:vi.fn(),error:vi.fn(),info:vi.fn(),debug:vi.fn()}} as unknown as PluginContext;
    const runtime={companyId,token:"fixture",publicUrl:"https://example.invalid",config:{notifyOnPendingInteractions:true,approvalsChatId:"-1001234567890",approvalsTopicId:"7"}};
    const notifier=createPendingInteractionNotifier(ctx,()=>runtime);
    await notifier.scan(); await notifier.scan(); await notifier.scan(); await notifier.scan();
    expect(manifest.minimumHostVersion).toBe("2026.1207.0");
    expect(windows).toEqual([0,25,50,0]);
    expect(new Set(get.mock.calls.map(([id])=>id)).size).toBe(60);
    expect(ctx.http.fetch).not.toHaveBeenCalled();
    await expect(handlers["issues.list"]({companyId:"33333333-3333-4333-8333-333333333333",limit:25,offset:25},{invocationScope:{companyId}} as any)).rejects.toThrow();
  });
});
