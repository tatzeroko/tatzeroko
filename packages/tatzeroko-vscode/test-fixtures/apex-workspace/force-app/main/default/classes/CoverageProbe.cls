// Positions where the salesforce-coverage suite records which completions and
// signatures Salesforce's Apex server offers. Each line is one probe.
public with sharing class CoverageProbe {
	public static Integer twice(Integer value) {
		return value * 2;
	}
	public static Integer twice(Integer value, Integer times) {
		return value * times;
	}
	public static void run(String text) {
		Integer counter = 1;
		ContactController.search('a');
		CoverageProbe.twice(counter, 3);
		String upper = text.toUpperCase();
		List<Probe__c> rows = [SELECT Score__c FROM Probe__c WHERE Score__c > 0];
		Contact person = new Contact(LastName = 'x');
		counter = counter + 1;
	}
}
