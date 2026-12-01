import { describe, expect, it } from "vitest";
import { TemplateRegistry, type TemplateVersion } from "./agent-template";

const definition: TemplateVersion = { id:"example",version:1,schemaVersion:1,kind:"knowledge",name:"Example",description:"Fixture",
  archetype:{id:"knowledge",version:2},requiredTools:[],optionalTools:[],defaultSkills:[],optionalSkills:[],inputs:[],
  modelConfiguration:{providerId:"scripted",modelId:"fixture",maxOutputTokens:100},policyReferences:[],
  executionLimits:{maxSteps:1,maxToolInvocations:1,maxDurationMs:100,maxRetries:0} };
describe("system template registry", () => {
  it("retains independent copies on registration, listing and exact reads", () => {
    const v1 = structuredClone(definition), v2 = {...structuredClone(v1),version:2,name:"New name"};
    const catalog = new TemplateRegistry([v1,v2],v=>v);
    v1.name = "Changed outside";
    catalog.list()[0]!.inputs.push({key:"name",label:"Injected",type:"string",maxLength:100,required:true});
    catalog.exact(v2)!.name = "Mutated read";
    expect(catalog.exact(v1)).toMatchObject({name:"Example",version:1,inputs:[]});
    expect(catalog.exact(v2)).toMatchObject({name:"New name",version:2});
    expect(catalog.exact({...v1,version:3})).toBeNull();
  });
  it("rejects duplicate identity, capacity overflow and failed definition validation", () => {
    expect(()=>new TemplateRegistry([definition,definition],v=>v)).toThrow("Duplicate template version");
    expect(()=>new TemplateRegistry(Array(33).fill(definition),v=>v)).toThrow("capacity");
    expect(()=>new TemplateRegistry([definition],()=>{throw new Error("invalid dependency");})).toThrow("invalid dependency");
  });
});
