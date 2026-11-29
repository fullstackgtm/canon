export const segmentSql =
  "industry IN ('Software','Fintech','Healthcare') AND country IN ('US','GB') AND employees BETWEEN 200 AND 2000";
export const segmentFilter = {
  industry: ["Software", "Fintech", "Healthcare"],
  country: ["US", "GB"],
  employeeMin: 200,
  employeeMax: 2000,
};
export const projectionFilter = [
  { field: "industry", op: "in", value: ["Software", "Fintech", "Healthcare"] },
  { field: "country", op: "in", value: ["US", "GB"] },
  { field: "employees", op: "gte", value: 200 },
  { field: "employees", op: "lte", value: 2000 },
];
export const icp = {
  base: 0,
  industries: { software: 40 },
  countries: { us: 20 },
  employeeBands: [{ min: 200, max: 2000, weight: 40 }],
};
export const queries: Record<string, string> = {
  Q1: `SELECT jsonb_build_object('total',(SELECT count(*) FROM accounts WHERE industry='Software' AND country='US' AND employees>=200),'rows',coalesce(jsonb_agg(r),'[]')) AS answer FROM (SELECT domain,employees FROM accounts WHERE industry='Software' AND country='US' AND employees>=200 ORDER BY employees DESC,id LIMIT 50) r`,
  Q2: `SELECT jsonb_build_object('domain',domain,'contacts',(SELECT jsonb_agg(email ORDER BY email) FROM contacts WHERE \"accountId\"=a.id),'deals',(SELECT jsonb_agg(jsonb_build_object('id',id,'amount',amount) ORDER BY id) FROM deals WHERE \"companyId\"=a.id),'changes',(SELECT jsonb_agg(value ORDER BY seq DESC) FROM change_history)) AS answer FROM accounts a WHERE domain='co-000000000.example.com'`,
  Q3: `SELECT coalesce(jsonb_agg(r),'[]') AS answer FROM (SELECT 'account' AS object,id,name AS title,domain AS detail FROM accounts WHERE name ILIKE '%nova%' UNION ALL SELECT 'contact',id,"fullName",email FROM contacts WHERE "fullName" ILIKE '%nova%' OR email ILIKE '%nova%' LIMIT 25) r`,
  Q3b: `SELECT coalesce(jsonb_agg(r),'[]') AS answer FROM (SELECT 'account' AS object,id,name AS title,domain AS detail FROM accounts WHERE name ILIKE '%ova%' UNION ALL SELECT 'contact',id,"fullName",email FROM contacts WHERE "fullName" ILIKE '%ova%' OR email ILIKE '%ova%' LIMIT 25) r`,
  Q4: `SELECT to_jsonb(count(*)) AS answer FROM accounts WHERE ${segmentSql}`,
  Q5: `SELECT jsonb_object_agg(dim,groups) AS answer FROM (SELECT dim,jsonb_object_agg(key,n) AS groups FROM (SELECT 'industry' AS dim,industry AS key,count(*) AS n FROM accounts WHERE ${segmentSql} GROUP BY industry UNION ALL SELECT 'country',country,count(*) FROM accounts WHERE ${segmentSql} GROUP BY country UNION ALL SELECT 'ownerId',"ownerId",count(*) FROM accounts WHERE ${segmentSql} GROUP BY "ownerId" UNION ALL SELECT 'sizeBand',size_band(employees),count(*) FROM accounts WHERE ${segmentSql} GROUP BY size_band(employees)) s GROUP BY dim) t`,
  Q6: `SELECT coalesce(jsonb_object_agg(stage||'|'||"ownerId",jsonb_build_array(n,amount,weighted)),'{}') AS answer FROM (SELECT stage,"ownerId",count(*) n,sum(amount) amount,sum(amount*probability) weighted FROM deals WHERE NOT "isClosed" GROUP BY stage,"ownerId") s`,
  Q7: `SELECT coalesce(jsonb_object_agg(mth,jsonb_build_array(n,amount)),'{}') AS answer FROM (SELECT to_char("closeDate",'YYYY-MM-01') AS mth,count(*) n,sum(amount) amount FROM deals WHERE "isWon" AND "closeDate">='2024-11-01' AND "closeDate"<'2026-11-01' GROUP BY mth) s`,
  Q8: `WITH u AS (UPDATE accounts SET fit=(CASE WHEN industry='Software' THEN 40 ELSE 0 END)+(CASE WHEN country='US' THEN 20 ELSE 0 END)+(CASE WHEN employees BETWEEN 200 AND 2000 THEN 40 ELSE 0 END) RETURNING fit) SELECT to_jsonb(count(*)) AS answer FROM u WHERE fit=100`,
  Q9: `SELECT to_jsonb(count(*)) AS answer FROM contacts c JOIN accounts a ON a.id=c."accountId" WHERE a.fit=100 AND c.title ILIKE '%VP%' AND c.title ILIKE '%Sales%'`,
};
