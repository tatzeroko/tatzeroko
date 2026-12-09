// The projects the SOQL coverage cases are asked in. Paths are virtual;
// nothing is written to disk.
//
// Projects:
//   /w  main project. Package dirs: app (package App, depends on Base, Ext and
//       Managed), base (package Base, same project).
//   /x  separate unnamespaced project, package Ext (declared dependency of App).
//   /y  separate unnamespaced project, package Hidden (NOT declared).
//   /m  separate project, namespace "ns", package Managed (declared).

const NS = 'xmlns="http://soap.sforce.com/2006/04/metadata"';

const field = (name: string, type: string, extra = "") =>
	`<?xml version="1.0" encoding="UTF-8"?>
<CustomField ${NS}>
    <fullName>${name}</fullName>
    <label>${name}</label>${extra}
    <type>${type}</type>
</CustomField>
`;
const lookup = (
	name: string,
	type: string,
	referenceTo: string,
	relationshipName: string,
) =>
	field(
		name,
		type,
		`
    <referenceTo>${referenceTo}</referenceTo>
    <relationshipName>${relationshipName}</relationshipName>`,
	);
const object = (label: string) =>
	`<?xml version="1.0" encoding="UTF-8"?>
<CustomObject ${NS}>
    <label>${label}</label>
</CustomObject>
`;

export const manifests: Record<string, object> = {
	"/w/sfdx-project.json": {
		packageDirectories: [
			{
				path: "app",
				package: "App",
				default: true,
				dependencies: [
					{ package: "Base" },
					{ package: "Ext" },
					{ package: "Managed@1.0.0-1" },
				],
			},
			{ path: "base", package: "Base" },
		],
	},
	"/x/sfdx-project.json": {
		packageDirectories: [{ path: "src", package: "Ext" }],
	},
	"/y/sfdx-project.json": {
		packageDirectories: [{ path: "src", package: "Hidden" }],
	},
	"/m/sfdx-project.json": {
		namespace: "ns",
		packageDirectories: [{ path: "src", package: "Managed" }],
	},
};

const SO = "/w/.sfdx/tools/sobjects/standardObjects";

export const files: Record<string, string> = {
	// --- custom objects of the app package -------------------------------
	"/w/app/objects/Invoice__c/Invoice__c.object-meta.xml": object("Invoice"),
	"/w/app/objects/Invoice__c/fields/Amount__c.field-meta.xml": field(
		"Amount__c",
		"Currency",
	),
	"/w/app/objects/Invoice__c/fields/Account__c.field-meta.xml": lookup(
		"Account__c",
		"Lookup",
		"Account",
		"Invoices",
	),
	"/w/app/objects/Invoice__c/fields/Parent__c.field-meta.xml": lookup(
		"Parent__c",
		"Lookup",
		"Invoice__c",
		"Children",
	),
	"/w/app/objects/Line__c/Line__c.object-meta.xml": object("Line"),
	"/w/app/objects/Line__c/fields/Invoice__c.field-meta.xml": lookup(
		"Invoice__c",
		"MasterDetail",
		"Invoice__c",
		"Lines",
	),
	"/w/app/objects/Line__c/fields/Quantity__c.field-meta.xml": field(
		"Quantity__c",
		"Number",
	),
	// A custom field on a standard object, with the object file retrieved.
	"/w/app/objects/Account/Account.object-meta.xml": object("Account"),
	"/w/app/objects/Account/fields/Tier__c.field-meta.xml": field(
		"Tier__c",
		"Text",
	),
	// --- base package (same project, declared dependency) ----------------
	"/w/base/objects/Shared__c/Shared__c.object-meta.xml": object("Shared"),
	"/w/base/objects/Shared__c/fields/Code__c.field-meta.xml": field(
		"Code__c",
		"Text",
	),
	// --- /x: other project, declared dependency --------------------------
	"/x/src/objects/Ext__c/Ext__c.object-meta.xml": object("Ext"),
	"/x/src/objects/Ext__c/fields/Flag__c.field-meta.xml": field(
		"Flag__c",
		"Checkbox",
	),
	"/x/src/objects/ExtItem__c/ExtItem__c.object-meta.xml": object("Ext item"),
	"/x/src/objects/ExtItem__c/fields/Ext__c.field-meta.xml": lookup(
		"Ext__c",
		"Lookup",
		"Ext__c",
		"ExtItems",
	),
	"/x/src/objects/ExtItem__c/fields/Qty__c.field-meta.xml": field(
		"Qty__c",
		"Number",
	),
	// --- /y: other project, NOT a declared dependency --------------------
	"/y/src/objects/Hidden__c/Hidden__c.object-meta.xml": object("Hidden"),
	"/y/src/objects/Hidden__c/fields/Secret__c.field-meta.xml": field(
		"Secret__c",
		"Text",
	),
	// --- /m: namespace ns ------------------------------------------------
	"/m/src/objects/Widget__c/Widget__c.object-meta.xml": object("Widget"),
	"/m/src/objects/Widget__c/fields/Size__c.field-meta.xml": field(
		"Size__c",
		"Number",
	),
	"/m/src/objects/Gadget__c/Gadget__c.object-meta.xml": object("Gadget"),
	"/m/src/objects/Gadget__c/fields/Widget__c.field-meta.xml": lookup(
		"Widget__c",
		"Lookup",
		"Widget__c",
		"Gadgets",
	),
	"/m/src/objects/Gadget__c/fields/Label__c.field-meta.xml": field(
		"Label__c",
		"Text",
	),
	"/m/src/objects/Account/fields/Score__c.field-meta.xml": field(
		"Score__c",
		"Number",
	),
	// --- standard objects: describe classes as SFDX: Refresh SObject
	// Definitions writes them (the only standard-object source core reads).
	[`${SO}/Account.cls`]: `global class Account {
    global Id Id;
    global String Name;
    global String Phone;
    global Datetime CreatedDate;
    global User Owner;
    global Id OwnerId;
    global Account Parent;
    global List<Contact> Contacts;
}`,
	[`${SO}/Contact.cls`]: `global class Contact {
    global Id Id;
    global String Name;
    global String LastName;
    global String Phone;
    global Account Account;
    global Id AccountId;
    global User Owner;
}`,
	[`${SO}/User.cls`]: `global class User {
    global Id Id;
    global String Name;
    global User Manager;
}`,
	[`${SO}/Task.cls`]: `global class Task {
    global Id Id;
    global String Subject;
    global Name What;
    global Id WhatId;
    global Name Owner;
}`,
	[`${SO}/Case.cls`]: `global class Case {
    global Id Id;
    global String Subject;
    global Name Owner;
    global Id OwnerId;
}`,
};
