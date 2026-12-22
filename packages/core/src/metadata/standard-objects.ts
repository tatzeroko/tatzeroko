/**
 * API names of Salesforce's standard objects, from the Salesforce Object
 * Reference (`developer.salesforce.com/docs/atlas.en-us.object_reference`),
 * which gives each object a page. A name here says only that the name is an
 * object: no field, type or relationship is inferred, so an object missing
 * from the list is no worse typed than before, and an object the workspace
 * describes still decides its fields first.
 *
 * Kept by hand, because no copy of the reference ships with this package:
 * add a name when the reference publishes a standard object, remove one if
 * Salesforce retires it, and keep the list sorted and unique, which
 * `standard-objects.test.ts` checks. Names that are also Apex platform
 * classes (`Site`, `Network`, `Domain`, `Location`, `Address`) are left out,
 * since the two meanings cannot be told apart at a use site.
 */
const NAMES: ReadonlyArray<string> = [
	"Account",
	"AccountContactRelation",
	"AccountContactRole",
	"AccountHistory",
	"AccountShare",
	"ActivityHistory",
	"Asset",
	"AssetRelationship",
	"AssignmentRule",
	"AsyncApexJob",
	"Attachment",
	"Campaign",
	"CampaignMember",
	"Case",
	"CaseComment",
	"CaseContactRole",
	"CaseHistory",
	"CaseShare",
	"CaseTeamMember",
	"CaseTeamRole",
	"CaseTeamTemplate",
	"CaseTeamTemplateMember",
	"CaseTeamTemplateRecord",
	"CollaborationGroup",
	"CollaborationGroupMember",
	"CollaborationInvitation",
	"Contact",
	"ContactHistory",
	"ContactShare",
	"ContentDocument",
	"ContentDocumentLink",
	"ContentVersion",
	"Contract",
	"ContractContactRole",
	"ContractHistory",
	"ContractLineItem",
	"Document",
	"EmailMessage",
	"EmailMessageRelation",
	"EmailTemplate",
	"Entitlement",
	"EntitlementContact",
	"EntitySubscription",
	"Event",
	"EventRelation",
	"FeedComment",
	"FeedItem",
	"FeedLike",
	"Group",
	"GroupMember",
	"Individual",
	"Lead",
	"LeadHistory",
	"LeadShare",
	"LeadStatus",
	"Note",
	"Opportunity",
	"OpportunityCompetitor",
	"OpportunityContactRole",
	"OpportunityFieldHistory",
	"OpportunityHistory",
	"OpportunityLineItem",
	"OpportunityPartner",
	"OpportunityShare",
	"OpportunityStage",
	"OpportunityTeamMember",
	"Order",
	"OrderItem",
	"Organization",
	"OrgWideEmailAddress",
	"PermissionSet",
	"PermissionSetAssignment",
	"Pricebook2",
	"PricebookEntry",
	"Product2",
	"Profile",
	"Quote",
	"QuoteDocument",
	"QuoteLineItem",
	"RecordType",
	"ServiceContract",
	"Solution",
	"Task",
	"TaskRelation",
	"TaskStatus",
	"Topic",
	"TopicAssignment",
	"User",
	"UserRole",
	"WorkOrder",
	"WorkOrderLineItem",
];

/** The names lower-cased, since Apex names are case-insensitive. */
const LOWER_CASE = new Set(NAMES.map((name) => name.toLowerCase()));

/** Every standard object API name, sorted, as the reference spells it. */
export const STANDARD_OBJECT_NAMES: ReadonlyArray<string> = NAMES;

/**
 * Whether a type name is a standard object. Undefined metadata for it says
 * nothing against its being an object; only a suffix says so otherwise.
 */
export const isStandardObjectName = (type: string) =>
	LOWER_CASE.has(type.toLowerCase());

/**
 * Whether a type name has a suffix only SObjects carry (custom objects, events,
 * metadata types, shares, history and the like). Standard objects such as
 * `Account` have no suffix and are not recognised here.
 */
export const isSObjectName = (type: string) =>
	/__(?:c|e|mdt|b|x|share|history|feed|changeevent)$/i.test(type);
