import type { IAuthenticateGeneric, ICredentialTestRequest, ICredentialType, Icon, INodeProperties } from "n8n-workflow";

/** A company's Mattering Cloud API key, made in the console (API keys). */
export class MatteringApi implements ICredentialType {
  name = "matteringApi";
  displayName = "Mattering API";
  icon: Icon = { light: "file:../nodes/Mattering/mattering.svg", dark: "file:../nodes/Mattering/mattering.dark.svg" };
  documentationUrl = "https://github.com/Layer-Loop/mattering/tree/main/integrations/n8n";
  properties: INodeProperties[] = [
    {
      displayName: "API Key",
      name: "apiKey",
      type: "string",
      typeOptions: { password: true },
      default: "",
      required: true,
      placeholder: "mk_test_…",
      description: "A company API key from the Mattering console (API keys). It acts for the company: keep it in n8n's credentials only.",
    },
    {
      displayName: "Base URL",
      name: "baseUrl",
      type: "string",
      default: "https://mattering.ai/api/v1",
      description: "The Mattering API. Change it only for a test environment.",
    },
  ];
  authenticate: IAuthenticateGeneric = {
    type: "generic",
    properties: { headers: { Authorization: "=Bearer {{$credentials.apiKey}}" } },
  };
  test: ICredentialTestRequest = {
    request: { baseURL: "={{$credentials.baseUrl}}", url: "/products" },
  };
}
