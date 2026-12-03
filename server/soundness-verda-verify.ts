import { verifyFinding } from "./verify";

const rejections: string[] = [];
process.on("unhandledRejection", (e) => rejections.push(String(e)));
const empty = { fields: { founded_year: null, employees: null }, summary: "", evidence: [] };
const verdict = verifyFinding(empty, ["founded_year", "employees"], new Map());
console.log(JSON.stringify({ allNullFindingVerdict: verdict }));
