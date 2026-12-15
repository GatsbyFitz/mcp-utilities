import { registerEchoTool } from "./echo";
import { registerSearchDocsTool } from "./search-docs";
import { registerSearchGraphTool } from "./search-graph";
import { registerRequestDocumentTool } from "./request-document";
import { registerIngestionStatusTool } from "./ingestion-status";
import { registerSearchComplianceTool } from "./search-compliance";
import { registerSearchAerPerformanceTool } from "./search-aer-performance";
import { registerFindReferenceTool } from "./find-reference";
import { registerAddReferenceTool } from "./add-reference";
import { registerSubmitScheduleTool } from "./submit-schedule";

export function registerAllTools(server: any): void {
  registerEchoTool(server);
  registerSearchDocsTool(server);
  registerSearchGraphTool(server);
  registerRequestDocumentTool(server);
  registerIngestionStatusTool(server);
  registerSearchComplianceTool(server);
  registerSearchAerPerformanceTool(server);
  registerFindReferenceTool(server);
  registerAddReferenceTool(server);
  registerSubmitScheduleTool(server);
}