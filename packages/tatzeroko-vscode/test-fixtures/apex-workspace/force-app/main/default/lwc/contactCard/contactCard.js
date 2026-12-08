import { api, LightningElement } from "lwc";

export default class ContactCard extends LightningElement {
	@api contactId;

	handleClick() {
		this.dispatchEvent(new CustomEvent("select", { detail: this.contactId }));
	}
}
