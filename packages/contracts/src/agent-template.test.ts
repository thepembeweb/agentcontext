import { describe, expect, it } from "vitest";
import { TemplateConfigurationDto, TemplatePublicationDto } from "./agent-template";

const request = { template: {id:"lambda-insights",version:1}, generation:1, inputs:{name:"Checkout"}, optionalTools:[],optionalSkills:[] };
describe("template input boundary", () => {
  it.each(["constructor","prototype","__proto__","expression","tools","archetype"])("rejects the undeclared field %s",key => {
    const input = JSON.parse(JSON.stringify(request.inputs).slice(0,-1) + ',"' + key + '":"value"}');
    expect(TemplateConfigurationDto.safeParse({...request,inputs:input}).success).toBe(false);
  });
  it("bounds text, resources and exact component selections",()=>{
    const tool = {id:"lambda-logs",version:1};
    for (const value of [{...request,inputs:{name:"x".repeat(101)}}, {...request,inputs:{maxOutputTokens:1.2}},
      {...request,optionalTools:[tool,tool]}, {...request,optionalSkills:Array.from({length:33},(_,i)=>({id:"skill"+i,version:1}))},
      {...request,inputs:{knowledgeScopes:Array(17).fill({type:"workspace",workspaceId:"x"})}},
      {...request,template:{id:"lambda-insights",version:"latest"}}]) expect(TemplateConfigurationDto.safeParse(value).success).toBe(false);
    expect(TemplatePublicationDto.safeParse({fromTemplate:request,profileId:null,expectedVersionId:null,expectedRevision:0,composition:{}}).success).toBe(false);
  });
});
