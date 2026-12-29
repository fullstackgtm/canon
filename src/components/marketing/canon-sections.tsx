import type { ReactNode } from "react";
import Link from "next/link";
import { DomainStartForm } from "./domain-start-form";

type Point = [lead: string, body: ReactNode];
type Row = [label: string, value: string];

const fillPoints: Point[] = [
  ["Built from your website.", "Canon reads your public site and works out who you sell to: industries, company sizes, regions and job titles."],
  ["Companies and the people at them.", "Each person comes with a name and company, plus the title, seniority and LinkedIn profile Canon finds. Look up emails and phone numbers with credits when you need them."],
  ["Your own spreadsheet too.", "Bring in one Excel or CSV file with companies, people and deals. You match its columns and statuses, and see what every row will do before anything is saved."],
  ["Your old CRM's files.", "Moving from Pipedrive, Zoho CRM or another CRM that exports CSV files? Canon shows which files to bring in, in what order, and links the companies, people, deals and notes in them by their IDs."],
  ["Canon keeps looking for new buyers.", "It searches for companies and people by industry, company size, region and job title, and holds the new matches until you approve them."],
  ["Canon looks up missing work emails on its own.", "It works down the list from the buyers who fit best and saves only verified addresses. This uses part of your free monthly credits and none that you bought."],
  ["Updates from your conversations.", "Let Canon read your email, LinkedIn messages or Granola notes on your ChatGPT plan, and it suggests next steps, close dates and new contacts."],
];

// Counts from a real workspace. Replace them only with another real fill's counts.
const fillExample: Row[] = [
  ["Filled on", "2026-10-16"],
  ["Companies", "17,560"],
  ["People", "86,257"],
  ["People found in", "11 minutes"],
];

const cleanPoints: Point[] = [
  ["Your edits hold through a sync.", "When Salesforce or HubSpot sends a different value for a field you edited, Canon keeps yours, shows you both and lets you switch."],
  ["New records are checked against the ones you have.", "Companies match by domain. People match by email, LinkedIn profile, or name at the same company."],
  ["Canon merges clear duplicates of a person.", "Each pair is on a list for at least three days before it merges, and you can undo the merge. Companies and less certain matches are listed for you to decide."],
  ["One deal from two CRMs.", "A deal that HubSpot copied from Salesforce shows up once."],
  ["Changes have a history.", "Open a record to see who or what changed it, and when."],
];

const conflict: Row[] = [
  ["Deal", "Northwind Robotics renewal"],
  ["Field", "Close date"],
  ["You entered", "2027-03-31"],
  ["Salesforce says", "2027-03-15"],
  ["Canon keeps", "2027-03-31"],
  ["You can click", "Use Salesforce's close date"],
];

const steps = [
  {
    title: "Canon finds a change",
    body: "A buyer mentions a new signing date in an email, and Canon suggests updating the deal.",
  },
  {
    title: "You see the evidence",
    body: "The suggested date comes with the buyer's exact words.",
  },
  {
    title: "You decide what gets saved",
    body: "Accept it yourself, or let an admin's rule accept suggestions once a separate check confirms the quote supports them. The record keeps the quote.",
  },
];

const customPoints: Point[] = [
  ["Ask for the page you want.", "Click the pencil on a company, person or deal and describe how you work. Canon rearranges the page or builds a new one, on your own ChatGPT plan. It stays your own version until an admin or manager shares it."],
  ["Turn on the modules you need.", "Reports, Forecast, Commissions, Deal rooms and Customer success are modules. An admin switches each one on or off."],
  ["Shape the data too.", <>Add your own objects, fields and pipelines, or <Link className="underline" href="/connect">have Claude Code or Codex set them up for you</Link>.</>],
  ["Bring your own modules.", "Install one from a public or private GitHub repository, or write one with Canon's open-source kit."],
];

const customExample: Row[] = [
  ["You ask for", "“Open deals with no next step, biggest first”"],
  ["Canon builds", "Deals to unblock: company, owner, amount, close date"],
  ["Saved as", "Your own version"],
  ["Modules on", "Reports, Forecast, Deal rooms"],
  ["Your object", "Renewals"],
];

function Points({ points }: { points: Point[] }) {
  return (
    <ul className="canon-proofs">
      {points.map(([lead, body]) => (
        <li key={lead}>
          <strong>{lead}</strong> {body}
        </li>
      ))}
    </ul>
  );
}

function Card({ caption, rows }: { caption: string; rows: Row[] }) {
  return (
    <figure className="canon-figure">
      <dl className="canon-receipt">
        {rows.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <figcaption>{caption}</figcaption>
    </figure>
  );
}

export function CanonSections() {
  return (
    <div className="canon-sections">
      <section id="data" className="canon-section">
        <div className="container canon-receipt-grid">
          <div>
            <h2>Your CRM fills itself</h2>
            <p className="canon-lede">
              Most CRMs start empty and leave you to find the data. Canon comes with the companies
              and people in your market.
            </p>
            <Points points={fillPoints} />
          </div>
          <Card caption="A real workspace that Canon filled." rows={fillExample} />
        </div>
      </section>

      <section id="clean" className="canon-section">
        <div className="container canon-receipt-grid">
          <div>
            <h2>Your CRM stays clean</h2>
            <p className="canon-lede">
              Canon checks what comes in against what you already have, and your own edits win.
            </p>
            <Points points={cleanPoints} />
          </div>
          <Card caption="Example: Salesforce disagrees with your edit." rows={conflict} />
        </div>
      </section>

      <section id="how-it-works" className="canon-section">
        <div className="container">
          <h2>How a suggested change gets into Canon</h2>
          <p className="canon-lede">
            When Canon suggests a new value from its research or a conversation you connect, the
            evidence comes with it.
          </p>
          <ol className="canon-steps">
            {steps.map((step) => (
              <li key={step.title}>
                <strong>{step.title}</strong>
                <span>{step.body}</span>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section id="customize" className="canon-section">
        <div className="container canon-receipt-grid">
          <div>
            <h2>Describe how you work. Canon builds the page.</h2>
            <p className="canon-lede">
              Canon starts with companies, people and deals. Add the modules your team needs and
              change the pages in plain English.
            </p>
            <Points points={customPoints} />
          </div>
          <Card caption="Example: a page and an object added to a workspace." rows={customExample} />
        </div>
      </section>

      <section className="canon-section canon-cta">
        <div className="container">
          <h2>See your market in Canon</h2>
          <p className="canon-lede">
            Enter your website to see who belongs in your CRM. When you open your workspace, Canon
            fills it with the companies that fit and the people at them.
          </p>
          <DomainStartForm />
        </div>
      </section>
    </div>
  );
}
