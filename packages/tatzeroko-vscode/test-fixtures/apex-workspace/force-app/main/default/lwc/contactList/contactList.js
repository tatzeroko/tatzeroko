import { LightningElement } from "lwc";

export default class ContactList extends LightningElement {
	title = "Contacts";
	selectedId;

	get hasSelection() {
		return Boolean(this.selectedId);
	}

	handleSelect(event) {
		this.selectedId = event.detail;
	}
}
