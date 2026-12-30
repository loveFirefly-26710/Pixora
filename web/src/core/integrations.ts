/** Export templates only. Never persist a live API token in a configuration file. */
export function uploadTemplates(base:string){
  const endpoint=base.replace(/\/+$/,"")+"/api/v2/me/images";
  const headers={Authorization:"Bearer <PIXORA_TOKEN>"};
  return {
    endpoint,
    picgo:{url:endpoint,paramName:"file",jsonPath:"data.url",customHeader:JSON.stringify(headers),customBody:"{}"},
    sharex:{Name:"Pixora V2",DestinationType:"ImageUploader",RequestMethod:"POST",RequestURL:endpoint,
      Headers:headers,Body:"MultipartFormData",FileFormName:"file",URL:"{json:data.url}"}
  };
}
