<vibe-turn session="{{id}}" turn="{{turn}}" status="{{status}}"{% if escalated %} escalated="true"{% endif %}{% if not alive %} dead="true"{% endif %}>
{% if error %}
<error>{{error}}</error>
{% endif %}
{{response}}
{% if escalated and trace %}
<activity>
{% for entry in trace %}
- {{entry}}
{% endfor %}
{% if traceOverflow %}
- … {{traceOverflow}} earlier tool call(s) not shown
{% endif %}
</activity>
{% endif %}
{% if responseTruncated %}
(truncated{% if published and status == "completed" and not error %}; full output: agent://{{id}}{% else %}; full turn: history://{{id}}?turns=-1{% endif %})
{% endif %}
</vibe-turn>
